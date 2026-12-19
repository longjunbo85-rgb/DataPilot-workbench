import path from 'node:path';
export function screenshotPath(name: string) {
  const root = process.env.DP_CAPTURE_ROOT;
  if (!root || !path.isAbsolute(root) || path.basename(name) !== name ||
      !path.basename(path.dirname(root)).startsWith('browser-') ||
      path.dirname(path.dirname(root)) !== path.resolve('evidence/codex/checks')) {
    throw Error('缺少安全的截图目录');
  }
  return path.join(root,name);
}
