/* Task Manager defaults, so a new device can go straight to Google sign-in.
 * None of these are secrets: the backend link only answers signed-in sessions for
 * OWNER_EMAIL, and the client ID only identifies the sign-in app.
 * Values saved in a browser's Settings screen override these. */
window.TM_DEFAULTS = {
  backendUrl: 'https://script.google.com/macros/s/AKfycbwC3UpOhVgs3o4dPYyZZsXR8Rl89Wn3-0pXXvAxNpu-yy9u8ePgBj2ysxh3TiC5kp4r/exec',
  clientId: '',     // optional: the backend supplies it from its GOOGLE_CLIENT_ID property
  me: 'Reuben Samuel'
};
