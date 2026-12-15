FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ffmpeg python3 fonts-liberation fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --chmod=0644 render.py /app/render.py
ENV MEDIA_RENDERER_HOST=0.0.0.0
ENV XDG_CACHE_HOME=/tmp/.cache PYTHONDONTWRITEBYTECODE=1
USER 65534:65534
RUN python3 /app/render.py --help >/dev/null \
    && test -x /usr/bin/ffmpeg && test -x /usr/bin/ffprobe \
    && fc-match -f '%{family}' 'Liberation Sans' | grep -q 'Liberation Sans' \
    && for lang in SC JP KR; do fc-match -f '%{family}' "Noto Sans CJK $lang" | grep -q "Noto Sans CJK $lang" || exit 1; done
EXPOSE 8789
CMD ["python3", "/app/render.py"]
