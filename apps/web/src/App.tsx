import { Navigate, Route, Routes } from "react-router-dom";
import { RequireAuth, RequireMaintain } from "./auth";
import { Login } from "./Login";
import { Simple } from "./Simple";
import { Workbench } from "./Workbench";
import { Admin } from "./Admin";
import { Graph } from "./Graph";
import { KnowledgeGraph } from "./KnowledgeGraph";
import { Secretary } from "./Secretary";
import { SecretaryDetail } from "./SecretaryDetail";

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<RequireAuth />}>
        <Route path="/simple" element={<Simple />} />
        <Route path="/" element={<Workbench />} />
        <Route path="/pages/:pageId" element={<Workbench />} />
        <Route path="/search" element={<Workbench />} />
        <Route path="/graph" element={<Graph />} />
        <Route path="/knowledge-graph" element={<KnowledgeGraph />} />
        <Route path="/secretary" element={<Secretary />} />
        <Route path="/secretary/:taskId" element={<SecretaryDetail />} />
        <Route element={<RequireMaintain />}>
          <Route path="/admin" element={<Admin />} />
        </Route>
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}