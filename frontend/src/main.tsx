import { createRoot } from 'react-dom/client';
import { App } from './App';
import { desktopBridge } from './bridge';
import './style.css';

createRoot(document.getElementById('root')!).render(<App bridge={desktopBridge} />);
