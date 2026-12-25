# DEPRECATED for production OCR (Mistral is the sole production path): docs/OCR_WORKER_STATUS.md.
# GPU OCR image for RunPod serverless (LOAD_BALANCER).
# No OpenSSH, no port 22. Health and HMAC OCR listen on 8001.
# Ubuntu 24.04 ships Python 3.12 so onnxruntime-gpu 1.20+ has wheels.
# Cloud Build does not need a GPU.
FROM nvidia/cuda:12.6.3-cudnn-runtime-ubuntu24.04@sha256:8aef630a54bc5c5146ae5ce68e6af5caa3df0fb690bb91544175c91f307e4356

LABEL org.opencontainers.image.source="https://github.com/0ssol1620-byte/tavonel-saas-foundation"

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp \
    PORT=8001 \
    PORT_HEALTH=8002 \
    HEALTH_CHECK_PATH=/ping \
    PIP_BREAK_SYSTEM_PACKAGES=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 python3-pip python3-venv ca-certificates curl \
        libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && python3 --version \
    && useradd --system --uid 10001 --create-home --home-dir /home/ocr ocr \
    && if dpkg -l | grep -qi openssh; then echo "OpenSSH must not be installed" >&2; exit 1; fi

WORKDIR /app
COPY requirements.txt ./
RUN python3 -m pip install --no-cache-dir --ignore-installed -r requirements.txt
# Models are fetched and digest-checked at build time; workers never download model code.
COPY materialize_models.py ./
RUN python3 materialize_models.py && rm materialize_models.py
COPY app.py jev_gate.py jev_pageflags.py jev_pageflags_shadow.py jev_decision_gateway.py jev_pageflags_gateway.py jev_postocr.py jev_postocr_shadow.py jev_docstruct.py jev_docstruct_shadow.py jev_pagedup.py jev_pagedup_shadow.py ./
RUN chown -R ocr:ocr /app /home/ocr
USER ocr

EXPOSE 8001 8002
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8001/health
CMD ["python3", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8001", "--no-access-log"]
