import { createRoot } from 'react-dom/client';
import { AppShell } from '../start/AppShell';

const root = document.getElementById('root');
if (root) createRoot(root).render(<AppShell />);
