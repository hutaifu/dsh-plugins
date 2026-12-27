import os
import sys

MD = r'D:\dsh-workspace\_voice\index-tts2'
SRC = r'D:\dsh-workspace\_voice\indextts-src\index-tts-main'
REF = r'D:\dsh-workspace\dsh-feiyu-voice\assets\aemeath_v10.wav'
os.environ.setdefault('HF_ENDPOINT', 'https://hf-mirror.com')
sys.path.insert(0, SRC)

from indextts.infer_v2 import IndexTTS2

text = sys.argv[1] if len(sys.argv) > 1 else '主人，我是爱弥斯，这是用定稿声音说的一句话。'
out = sys.argv[2] if len(sys.argv) > 2 else r'D:\dsh-workspace\_voice\Aemeath\test_v10.wav'

tts = IndexTTS2(
    cfg_path=os.path.join(MD, 'config.yaml'),
    model_dir=MD,
    use_fp16=True,
    device='cuda',
    use_cuda_kernel=False,
)
print('model ready', flush=True)

tts.infer(spk_audio_prompt=REF, text=text, output_path=out)
print('ok', out, os.path.getsize(out), flush=True)
