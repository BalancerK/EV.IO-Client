// The PC's state once a second, for a session that ends in a crash of the PC: free memory, processor
// use, the NVIDIA card's temperature, memory, use and power (when there is one). Each line is forced to
// the disk at once, so the last second before a hang is kept (health.jsonl).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

export function startHealthLog(file: string, extra: () => unknown = () => undefined): () => void {
  const fd = fs.openSync(file, "a");
  let gpu: { at: number; temp: number; mem: number; use: number; watts: number } | null = null;
  // one nvidia-smi that repeats by itself, not a new program each second
  const smi = spawn("nvidia-smi", ["--query-gpu=temperature.gpu,memory.used,utilization.gpu,power.draw", "--format=csv,noheader,nounits", "-l", "1"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  smi.on("error", () => { /* no NVIDIA card */ });
  smi.stdout.on("data", (d) => { const v = String(d).trim().split("\n").at(-1)!.split(",").map(Number); if (v.length === 4) gpu = { at: Date.now(), temp: v[0], mem: v[1], use: v[2], watts: v[3] }; });
  const times = () => os.cpus().reduce((a, c) => { const t = c.times, all = t.user + t.nice + t.sys + t.idle + t.irq; return [a[0] + all, a[1] + t.idle]; }, [0, 0]);
  let last = times();
  const timer = setInterval(() => {
    const now = times(), all = now[0] - last[0], cpu = all ? Math.round(100 * (1 - (now[1] - last[1]) / all)) : 0; last = now;
    // gpu.age: how old the card's numbers are (ms); growing means the driver no longer answers
    const row = { at: new Date().toISOString(), freeMB: Math.round(os.freemem() / 1048576), cpu, gpu: gpu && { age: Date.now() - gpu.at, temp: gpu.temp, mem: gpu.mem, use: gpu.use, watts: gpu.watts }, game: extra() };
    try { fs.writeSync(fd, JSON.stringify(row) + "\n"); fs.fsyncSync(fd); } catch { /* disk full: play on */ }
  }, 1000);
  return () => { clearInterval(timer); smi.kill(); try { fs.closeSync(fd); } catch { /* closed */ } };
}
