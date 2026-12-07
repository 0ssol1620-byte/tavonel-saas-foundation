FROM python:3.13-slim-bookworm@sha256:b6bd71b0dd3811ddbcbc523ec2965fd1e1bcfdf7a20ab24679273d3bee726129

# Same base image digest as quarantine-sidecar/cdr-cloudrun/Dockerfile. No apt packages: the splitter
# needs no LibreOffice, no fonts and no scanner, so the image carries no system package of its own.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp \
    PORT=8080

RUN useradd --system --uid 10001 --create-home --home-dir /home/split split
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# NOTICE travels with the distribution it describes. The code is copied root-owned: the service user
# can read and run it but cannot edit it or write bytecode next to it, which is what a process that
# parses attacker bytes should be able to do least.
COPY app.py request_boundary.py runner.py split_core.py split_limits.py NOTICE ./
USER split

EXPOSE 8080
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]
