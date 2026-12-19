import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Shell } from './studio/r3-shell/Shell';

import App from './App';
import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/components.css';

import './styles/pro.css';
const container = document.getElementById('root');
if (!container) {
  throw new Error('找不到根节点 #root');
}

createRoot(container).render(
  <StrictMode>
    {['/','/studio','/demo'].includes(location.pathname) ? <Shell/> : <App />}
  </StrictMode>
);


import './styles/interior.css';
