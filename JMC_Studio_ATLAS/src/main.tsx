import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {AtlasErrorBoundary} from './components/AtlasErrorBoundary';
window.addEventListener('error',e=>console.error('ATLAS error',e.message));
window.addEventListener('unhandledrejection',e=>console.error('ATLAS promise rejected',e.reason));
import './index.css';
import './styles/atlas-flagship.css';

createRoot(document.getElementById('root')!).render(<AtlasErrorBoundary><App /></AtlasErrorBoundary>);

import "./styles/canvas-v5.css";
