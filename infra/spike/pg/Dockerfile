# Spike A：PG16 + pgvector + pg_jieba + citext
# 多阶段：builder 从源码编译 pgvector 与 pg_jieba，runtime 用 postgres:16-bookworm 仅拷产物。
# 不依赖 pgvector/pgvector 镜像（镜像加速对其 403），基础镜像统一为 postgres:16-bookworm。

FROM postgres:16-bookworm AS builder
ENV DEBIAN_FRONTEND=noninteractive
# 换国内 Debian 源（tuna 实测 ~21MB/s，远快于 aliyun ~1MB/s）+ apt 超时重试
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g; s|security.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources \
 && printf 'Acquire::Retries "3";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\n' > /etc/apt/apt.conf.d/99timeout \
 && apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git cmake build-essential \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-server-dev-16 \
 && rm -rf /var/lib/apt/lists/*
# GitHub 直连不通时经宿主机代理（WSL NAT 下用宿主机 IP，非 127.0.0.1）
ARG HOST_PROXY=http://172.29.64.1:7897
# pgvector（用 PGDG pg_config，pkglibdir/sharedir 与 runtime 一致）
RUN git -c http.proxy="$HOST_PROXY" -c https.proxy="$HOST_PROXY" \
      clone --depth 1 --branch v0.8.0 https://github.com/pgvector/pgvector /tmp/pgvector \
 && cd /tmp/pgvector \
 && make PG_CONFIG=/usr/bin/pg_config -j"$(nproc)" \
 && make PG_CONFIG=/usr/bin/pg_config install
# pg_jieba（含 libjieba 子模块词典；子模块克隆同样走代理）
RUN git -c http.proxy="$HOST_PROXY" -c https.proxy="$HOST_PROXY" \
      clone --depth 1 --recursive --shallow-submodules \
      https://github.com/jaiminpan/pg_jieba /tmp/pg_jieba \
 && cd /tmp/pg_jieba \
 && cmake -DPostgreSQL_PG_CONFIG=/usr/bin/pg_config \
      -DPostgreSQL_TYPE_INCLUDE_DIR=/usr/include/postgresql/16/server \
      -DCMAKE_BUILD_TYPE=Release . \
 && make -j"$(nproc)" \
 && make install

FROM postgres:16-bookworm AS runtime
# pgvector 产物
COPY --from=builder /usr/lib/postgresql/16/lib/vector.so /usr/lib/postgresql/16/lib/vector.so
COPY --from=builder /usr/share/postgresql/16/extension/vector.control /usr/share/postgresql/16/extension/vector.control
COPY --from=builder /usr/share/postgresql/16/extension/vector--*.sql /usr/share/postgresql/16/extension/
# pg_jieba 产物
COPY --from=builder /usr/lib/postgresql/16/lib/pg_jieba.so /usr/lib/postgresql/16/lib/pg_jieba.so
COPY --from=builder /usr/share/postgresql/16/extension/pg_jieba.control /usr/share/postgresql/16/extension/pg_jieba.control
COPY --from=builder /usr/share/postgresql/16/extension/pg_jieba--*.sql /usr/share/postgresql/16/extension/
COPY --from=builder /usr/share/postgresql/16/tsearch_data/ /usr/share/postgresql/16/tsearch_data/