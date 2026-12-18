// Vercel Function for every /api/* request (vercel.json rewrites them here; req.url keeps the original path).
// The Nest app lives in dist/serverless.js, built by `turbo run build --filter=@repairos/api` before Vercel bundles this.
export { default } from '../dist/serverless.js';


