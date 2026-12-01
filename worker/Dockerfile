# silo-whisper-worker
# Cloud Run Jobs 用コンテナ。音声のダウンロード→変換→自前ホスティングのWhisperで書き起こし
# →Claude Haikuで要約→silo(Supabase)にリサーチとして登録、までを1回の実行(= 1 job)で行う。
#
# モデル(large-v3)をイメージに同梱しておくことで、実行のたびに3GBをダウンロードし直すのを避ける。
# ビルド時に少し時間がかかるが、実行時の起動は速くなる。
FROM python:3.11-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# モデルをビルド時に1回だけダウンロードしてイメージに焼き込む
# (precision/速度のバランスで変えたい場合は WHISPER_MODEL を "medium" 等に変更してビルドし直す)
ARG WHISPER_MODEL=large-v3
ENV WHISPER_MODEL=${WHISPER_MODEL}
RUN python -c "from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='int8')"

COPY process.py .

ENTRYPOINT ["python", "process.py"]
