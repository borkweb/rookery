// cross.mjs — the cross-board routes of B4: links and GET /refs (links.mjs), moves (move.mjs), counts, history, backlinks and search (views.mjs), and POST /batch (batch.mjs).
import { routes as batchRoutes } from './batch.mjs';
import { routes as linkRoutes } from './links.mjs';
import { routes as moveRoutes } from './move.mjs';
import { routes as viewRoutes } from './views.mjs';

export const routes = [...linkRoutes, ...moveRoutes, ...viewRoutes, ...batchRoutes];
