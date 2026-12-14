// Built: these imports are in dist/ (✓ exact numbers from the source maps)
import { debounce } from 'lodash';
import dayjs from 'dayjs';
import { z } from 'zod';

window.demo = { debounce, dayjs, z };

document.querySelector('#report')?.addEventListener('click', async () => {
  const { loadReport } = await import('./charts.js');
  console.log(await loadReport());
});
