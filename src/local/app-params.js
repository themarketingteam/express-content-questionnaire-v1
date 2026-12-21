export const appParams = {
  appId: 'local-express-questionnaire', serverUrl: typeof window === 'undefined' ? 'http://localhost:5174' : window.location.origin,
  token: null, functionsVersion: undefined, fromUrl: typeof window === 'undefined' ? '' : window.location.href
};
export const EXPRESS_BASE44_APP_ID = 'local-express-questionnaire';
export const EXPRESS_BASE44_BACKEND_URL = 'http://localhost:5174';
export const EXPRESS_QUESTIONNAIRE_URL = typeof window === 'undefined' ? 'http://localhost:5174/' : window.location.origin + '/';
