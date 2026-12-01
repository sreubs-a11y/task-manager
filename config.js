/* Task Manager defaults, so a new device can go straight to Google sign-in.
 * None of these are secrets: the backend link only answers signed-in sessions for
 * OWNER_EMAIL, and the client ID only identifies the sign-in app.
 * Values saved in a browser's Settings screen override these. */
window.TM_DEFAULTS = {
  backendUrl: '',   // the Apps Script web app URL, ending in /exec
  clientId: '',     // ...apps.googleusercontent.com
  me: 'Reuben Samuel'
};
