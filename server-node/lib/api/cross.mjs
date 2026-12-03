// cross.mjs — the cross-board routes of B4: links and GET /refs (links.mjs), and moves (move.mjs).
import { routes as linkRoutes } from './links.mjs';
import { routes as moveRoutes } from './move.mjs';

export const routes = [...linkRoutes, ...moveRoutes];
