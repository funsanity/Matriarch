import { createRoot } from 'react-dom/client';
import '@matriarch/shared/ui/theme.css';
import '../../server/web/admin.css';
import './local.css';
import { createLocalClient, takeToken } from './api';
import { App } from './app';

const root = document.getElementById('root');
if (root) createRoot(root).render(<App client={createLocalClient(takeToken())} />);
