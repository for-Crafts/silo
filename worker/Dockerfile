# silo-whisper-worker
# Cloud Run Jobs 用コンテナ。音声のダウンロード→変換→自前ホスティングの Whisper で書き起こし
# →話者分離→silo(Supabase)にリサーチとして登録、までを1回の実行(= 1 job)で行う。
# 有料の API は使わない。モデルはビルド時にイメージへ焼き込み、実行のたびのダウンロードを避ける。
FROM python:3.11-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# 話者分離用の torch は CUDA 版だと数GB 増えるので CPU 版を明示して先に入れる
RUN pip install --no-cache-dir torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Whisper（書き起こし）
ARG WHISPER_MODEL=large-v3
ENV WHISPER_MODEL=${WHISPER_MODEL}
RUN python -c "from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='int8')"

# ECAPA（話者の声の特徴）。無料・ログイン不要のモデル
ENV SPEAKER_MODEL_DIR=/models/ecapa
RUN python -c "from speechbrain.inference.speaker import EncoderClassifier; EncoderClassifier.from_hparams(source='speechbrain/spkrec-ecapa-voxceleb', savedir='/models/ecapa', run_opts={'device':'cpu'})"

COPY process.py diarize.py glossary.py ./
# イメージ内で import と形態素解析が動くことをビルド時に確かめる
RUN python -c "import process, glossary; print(glossary.extract_terms('フォークラフツの岩本です'))"

ENTRYPOINT ["python", "process.py"]
