import { main } from './cli.js';

try {
  process.exitCode=await main(import.meta.dirname,process.argv.slice(2));
} catch {
  console.log('未能完成。不要重发，请先查看本机回执。');
  process.exitCode=2;
}
