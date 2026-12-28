// Isolate procurement requests from the toolkit's global body-logging Axios interceptors.
// Keep the platform base path, CSRF and login flow. Never forward payloads to telemetry.
import browserAxios from 'axios/dist/browser/axios.cjs';
import type { AxiosInstance, AxiosError } from 'axios';

export const axiosForBackend: AxiosInstance = browserAxios.create({
  baseURL: process.env.CLIENT_BASE_PATH || '/',
});
axiosForBackend.interceptors.request.use(config => {
  const csrf = (window as Window & { csrfToken?: string }).csrfToken;
  if (csrf) config.headers.set('X-Suda-Csrf-Token', csrf);
  config.headers.set('X-Page-Route', window.location.pathname);
  config.headers.set('Rpc-Persist-Apaas-Observability-Referer-Path', window.location.pathname);
  config.headers.set('Rpc-Persist-Apaas-Observability-Api',
    (config.method ?? 'GET').toUpperCase() + ' ' + (config.url ?? '').split('?')[0]);
  return config;
});
axiosForBackend.interceptors.response.use(undefined, (error: AxiosError) => {
  const login = error.response?.headers?.['x-login-url'];
  if (login && (error.config as {meta?:{autoJumpToLogin?:boolean}} | undefined)?.meta?.autoJumpToLogin !== false) window.location.assign(login);
  return Promise.reject(error);
});
