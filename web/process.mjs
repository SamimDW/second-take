import { analyze, repair, alignedBackup } from './engine.mjs';

self.onmessage = ({ data: { primary, backup, rate } }) => {
  try {
    const analysis = analyze(primary, backup, rate);
    const restored = repair(primary, backup, rate, analysis);
    const aligned = alignedBackup(backup, rate, analysis, primary.length);
    self.postMessage(
      { primary, backup: aligned, backupLength: backup.length, analysis, rate, restored },
      [primary.buffer, aligned.buffer, restored.buffer],
    );
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
