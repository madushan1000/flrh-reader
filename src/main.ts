import './styles.css';
import { start } from './app.ts';
import { notify } from './ui/dom.ts';

start().catch((err: Error) => {
  notify(`Failed to start: ${err.message}`, 'error', 10_000);
  console.error(err);
});
