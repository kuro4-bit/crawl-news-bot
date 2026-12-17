import { makeDigest, normalize, render } from './digest.js';
import { collect } from './sources.js';
import { addSummaries } from './summarize.js';

try {
  const items = normalize(await collect());
  console.error(`Đã đọc ${items.length} mục hợp lệ.`);
  const digest = await addSummaries(makeDigest(items));
  console.log(render(digest));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
