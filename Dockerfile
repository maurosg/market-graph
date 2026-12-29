FROM python:3.15.0-slim-trixie@sha256:2da676046630d7bf14c6764ae1143dc7fa0377a53f94bf5a642f0b214aca5bce

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /srv/market-graph
RUN groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app app
COPY --from=busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478 /bin/busybox /usr/local/bin/busybox
COPY --chown=app:app vendor/ ./vendor/
COPY --chown=app:app backend/requirements.txt .
RUN --mount=type=cache,id=zsolver-pip-py315,target=/root/.cache/pip \
    pip install -r requirements.txt
COPY --chown=app:app backend/app ./backend/app
COPY --chown=app:app backend/migrations ./backend/migrations
COPY --chown=app:app frontend ./frontend
USER app
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--app-dir", "backend", "--host", "0.0.0.0", "--port", "8000"]
