// The entry: take the token out of the URL before anything else runs or renders, then start the app.
import '@fontsource-variable/inter/wght.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { takeLaunch } from './token';

takeLaunch(window);
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
