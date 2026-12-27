// 量三个回环设备的实际 RMS：区分「回环没数据」和「数据被静音判据滤掉」。
// 用 Node 写 .py（PowerShell 的 here-string 会吞 Python 里的引号）。
import fs from 'node:fs'

const PY = [
  'import time, numpy as np, pyaudiowpatch as pw',
  '',
  'def rms_of(part):',
  '    with pw.PyAudio() as p:',
  '        devs = list(p.get_loopback_device_info_generator())',
  '        dev = next((d for d in devs if part.lower() in d["name"].lower()), None)',
  '        if dev is None:',
  '            return part, None, "no such device"',
  '        rate = int(dev["defaultSampleRate"])',
  '        chunks = []',
  '        def cb(data, frame_count, time_info, status):',
  '            chunks.append(np.frombuffer(data, dtype=np.int16))',
  '        stream = p.open(format=pyaudiowpatch.paInt16, channels=dev["maxInputChannels"],',
  '                        rate=rate, input_device_index=dev["index"], frames_per_buffer=1024,',
  '                        input_callback=cb)',
  '        stream.start()',
  '        time.sleep(3.0)',
  '        stream.stop()',
  '        stream.close()',
  '    if not chunks:',
  '        return dev["name"], None, "NO callbacks at all"',
  '    arr = np.concatenate(chunks).astype(np.float32) / 32768.0',
  '    rms = float(np.sqrt(np.mean(arr ** 2)))',
  '    peak = float(np.max(np.abs(arr)))',
  '    db = 20 * np.log10(rms + 1e-12)',
  '    return dev["name"], (rms, peak, db, len(arr)), f"{len(chunks)} callbacks, {len(arr)} samples"',
  '',
  'for part in ["GTS19", "High Definition Audio", "NVIDIA"]:',
  '    name, stat, note = rms_of(part)',
  '    if stat is None:',
  '        print(f"{part}: {note}")',
  '    else:',
  '        rms, peak, db, n = stat',
  '        print(f"{part}: rms={rms:.6f} peak={peak:.6f} dB={db:.1f} n={n} ({note})")',
  '',
].join('\n')

const f = 'D:/dsh-workspace/tmp-rms.py'
fs.writeFileSync(f, PY, 'utf8')
console.log('written', f)
