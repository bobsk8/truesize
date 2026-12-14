// Loaded on demand: Vite puts this in its own chunk.
import moment from 'moment';
import axios from 'axios';

export async function loadReport() {
  const { data } = await axios.get('/api/report');
  return { ...data, when: moment().format('LLL') };
}
