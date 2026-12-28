# ads-pilot as a server. Used by deploy/cloudflare and deploy/vps, settings: docs/server.md
FROM python:3.12-slim AS build
RUN pip install --no-cache-dir uv==0.13.9
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock README.md LICENSE ./
RUN uv sync --locked --no-dev --no-install-project
COPY src ./src
RUN uv sync --locked --no-dev --no-editable

FROM python:3.12-slim
RUN useradd --system --uid 10001 --create-home app && mkdir /data && chown app /data
COPY --from=build /app/.venv /app/.venv
USER app
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 ADS_PILOT_STORAGE=/data/ads-pilot.db PORT=8080
EXPOSE 8080
CMD ["ads-pilot-serve"]
