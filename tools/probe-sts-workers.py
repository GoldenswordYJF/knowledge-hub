import argparse
import contextlib
import json
import os
import queue
from queue import Empty
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
IPC_STDOUT = sys.stdout


def emit(event, **payload):
    print(json.dumps({"event": event, **payload}, ensure_ascii=False), file=IPC_STDOUT, flush=True)


def worker_main():
    import importlib.util
    import torch
    from sentence_transformers import MultiVectorEncoder
    spec = importlib.util.spec_from_file_location("probe_sts_model", Path(__file__).resolve().with_name("probe-sts-model.py"))
    probe_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(probe_module)
    IMPLEMENTATION_REVISION = probe_module.IMPLEMENTATION_REVISION
    load_local_implementation = probe_module.load_local_implementation

    model_path = (ROOT / "models/jina-colbert-v2").resolve()
    load_local_implementation(model_path)
    with contextlib.redirect_stdout(sys.stderr), contextlib.redirect_stderr(sys.stderr), torch.inference_mode():
        model = MultiVectorEncoder(
            str(model_path), trust_remote_code=True, local_files_only=True,
            revision="a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
            device="cuda", prompts={"query": "[QueryMarker] ", "document": "[DocumentMarker] "},
            similarity_fn_name="maxsim",
            model_kwargs={"torch_dtype": torch.bfloat16, "attn_implementation": "eager"},
        )
        model.eval()
        transformer = model[0]
        transformer.document_length = 512
        transformer.query_length = 32
        transformer.query_expansion = {"strategy": "fixed", "attend": True, "length": 32}
        model[2].skiplist_words = list(model[2].skiplist_words or [])
        torch.cuda.synchronize()
        emit("ready", pid=os.getpid(), implementationRevision=IMPLEMENTATION_REVISION,
             allocatedMiB=torch.cuda.memory_allocated() / 1024 / 1024,
             reservedMiB=torch.cuda.memory_reserved() / 1024 / 1024)
        for line in sys.stdin:
            command = json.loads(line)
            if command["command"] == "stop":
                break
            started = time.perf_counter()
            emit("start", taskId=command["taskId"], started=started)
            query_tensor = model.encode_query(command["query"], normalize_embeddings=False, show_progress_bar=False)
            documents = model.encode_document(command["documents"], batch_size=8,
                                              normalize_embeddings=False, show_progress_bar=False)
            torch.cuda.synchronize()
            emit("done", taskId=command["taskId"], started=started,
                 finished=time.perf_counter(), queryShape=list(query_tensor.shape),
                 documentShapes=[list(item.shape) for item in documents])
    emit("exit")


class Slot:
    def __init__(self, index, events, active_lock, active):
        self.index = index
        self.events = events
        self.active_lock = active_lock
        self.active = active
        self.process = None
        self.reader = None
        self.ready = None

    def start(self):
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        self.stderr_file = open(ROOT / f"var/sts-worker-{self.index}.log", "w", encoding="utf-8")
        self.process = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--worker"],
            cwd=str(ROOT), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self.stderr_file, text=True, encoding="utf-8", bufsize=1, env=env,
        )
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                event = self.events.get(timeout=max(0.01, deadline - time.monotonic()))
            except Empty:
                break
            if event.get("slot") == self.index and event.get("event") == "ready":
                self.ready = event
                return event
            if event.get("slot") == self.index and event.get("event") == "worker_error":
                raise RuntimeError(event)
        self.stderr_file.flush()
        raise TimeoutError(f"worker {self.index} not ready; poll={self.process.poll()}; log={self.stderr_file.name}")

    def _read(self):
        try:
            for line in self.process.stdout:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    self.events.put({"slot": self.index, "event": "worker_error", "line": line})
                    continue
                event["slot"] = self.index
                if event["event"] == "start":
                    with self.active_lock:
                        self.active[0] += 1
                        self.active[1] = max(self.active[1], self.active[0])
                elif event["event"] == "done":
                    with self.active_lock:
                        self.active[0] -= 1
                self.events.put(event)
        finally:
            self.events.put({"slot": self.index, "event": "eof", "pid": self.process.pid})

    def send(self, command):
        self.process.stdin.write(json.dumps(command, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def stop(self):
        if self.process and self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=10)
        if self.process and self.process.stdin:
            self.process.stdin.close()
        if getattr(self, "stderr_file", None):
            self.stderr_file.close()


def gpu_processes():
    executable = shutil.which("nvidia-smi")
    if not executable:
        return {}
    output = subprocess.check_output([
        executable, "--query-compute-apps=pid,used_memory",
        "--format=csv,noheader,nounits",
    ], text=True)
    processes = {}
    for line in output.splitlines():
        pid, memory = line.split(",", 1)
        if memory.strip() == "[N/A]":
            continue
        processes[int(pid.strip())] = int(memory.strip())
    return processes


def gpu_memory_used_mib():
    executable = shutil.which("nvidia-smi")
    if not executable:
        return None
    output = subprocess.check_output([
        executable, "--query-gpu=memory.used", "--format=csv,noheader,nounits",
    ], text=True)
    return int(output.splitlines()[0].strip())


def wait_event(events, slot, task_id, kind, timeout=120):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        event = events.get(timeout=max(0.01, deadline - time.monotonic()))
        if event.get("slot") == slot and event.get("taskId") == task_id and event.get("event") == kind:
            return event
    raise TimeoutError(f"missing {kind} slot={slot} task={task_id}")


def parent_main():
    events = queue.Queue()
    active_lock = threading.Lock()
    active = [0, 0]
    slots = [Slot(index, events, active_lock, active) for index in range(2)]
    checks = []
    timings = []
    try:
        ready = [slot.start() for slot in slots]
        assert all(event["implementationRevision"] == "bd55a5ec8e6c0fb1d6c26efb4b6a4a74ce8a88d3" for event in ready)
        assert all(900 < event["allocatedMiB"] < 1500 for event in ready)
        checks.append("R-740 two_persistent_gpu_workers_ready")
        memory_loaded = gpu_processes()
        worker_memory = {str(event["pid"]): memory_loaded.get(event["pid"]) for event in ready}

        long_documents = ["DP83867 EMIO GMII 25MHz IDELAYCTRL " * 400 for _ in range(8)]
        for index in range(20):
            slots[index % 2].send({"command": "encode", "taskId": f"load-{index}",
                                   "query": f"Zynq7000 DP83867 查询 {index}", "documents": long_documents})
        completed = {}
        while len(completed) < 20:
            event = events.get(timeout=120)
            if event.get("event") == "done" and str(event.get("taskId", "")).startswith("load-"):
                completed[event["taskId"]] = event
        for index in range(20):
            event = completed[f"load-{index}"]
            timings.append((event["finished"] - event["started"]) * 1000)
            assert event["queryShape"] == [32, 128]
            assert all(shape[0] <= 512 and shape[1] == 128 for shape in event["documentShapes"])
        assert active[0] == 0 and active[1] == 2
        checks.append("R-741 twenty_requests_max_two_gpu_forwards")

        cancelled_pid = slots[0].process.pid
        slots[0].send({"command": "encode", "taskId": "cancel-me", "query": "DP83867",
                       "documents": long_documents * 4})
        started = wait_event(events, 0, "cancel-me", "start")
        time.sleep(0.1)
        cancel_started = time.perf_counter()
        memory_before_cancel = gpu_memory_used_mib()
        slots[0].process.terminate()
        slots[0].process.wait(timeout=10)
        memory_after_cancel = gpu_memory_used_mib()
        cancel_ms = (time.perf_counter() - cancel_started) * 1000
        assert cancel_ms < 5000
        assert cancelled_pid not in gpu_processes()
        assert memory_before_cancel is not None and memory_after_cancel is not None
        assert memory_before_cancel - memory_after_cancel > 500
        checks.append("R-742 disconnect_terminates_active_worker")
        checks.append("R-745 killed_worker_vram_released")

        survivor_started = time.perf_counter()
        slots[1].send({"command": "encode", "taskId": "survivor", "query": "RK3588",
                       "documents": ["LPDDR5 Mali-G610"]})
        survivor = wait_event(events, 1, "survivor", "done")
        assert survivor["queryShape"] == [32, 128]
        checks.append("R-743 second_slot_survives_cancellation")

        replacement = Slot(0, events, active_lock, active)
        replacement_ready = replacement.start()
        assert replacement_ready["pid"] != cancelled_pid
        slots[0] = replacement
        slots[0].send({"command": "encode", "taskId": "recovered", "query": "Zynq7000",
                       "documents": ["PS 以太网 MAC"]})
        recovered = wait_event(events, 0, "recovered", "done")
        assert recovered["queryShape"] == [32, 128]
        checks.append("R-744 cancelled_slot_respawns")

        payload = {
            "passed": len(checks), "total": len(checks), "checks": checks,
            "ready": ready, "workerMemoryMiB": worker_memory,
            "maxConcurrentForwards": active[1], "requestCount": 20,
            "forwardMs": {"min": min(timings), "p50": sorted(timings)[len(timings) // 2],
                          "max": max(timings)},
            "cancelMs": cancel_ms, "cancelForwardStartedAt": started["started"],
            "gpuMemoryBeforeCancelMiB": memory_before_cancel,
            "gpuMemoryAfterCancelMiB": memory_after_cancel,
            "gpuMemoryReleasedMiB": memory_before_cancel - memory_after_cancel,
            "survivorMs": (survivor["finished"] - survivor["started"]) * 1000,
            "survivorWallMs": (survivor["finished"] - survivor_started) * 1000,
            "replacementPid": replacement_ready["pid"],
        }
        output = ROOT / "var/sts-workers-spike.json"
        output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    finally:
        for slot in slots:
            slot.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", action="store_true")
    args = parser.parse_args()
    if args.worker:
        worker_main()
    else:
        parent_main()
