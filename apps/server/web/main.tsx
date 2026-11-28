import { createRoot } from 'react-dom/client';
import '@matriarch/shared/ui/theme.css';
import './admin.css';
import { createApi } from './api';
import { App } from './app';

const root = document.getElementById('root');
if (root) createRoot(root).render(<App api={createApi()} />);
