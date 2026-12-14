// The hosts the connector talks to (Doc 0132 §4.1, §6; W2 design §1.2).
// Each member can be overridden from config.json "endpoints" (src/config.ts),
// for the Firebase emulator and relay instance runs of Doc 0132 §10.2.
//
// Author: Piero Zucchelli

export interface Endpoints {
  /** Callable functions: POST <functionsBase><name> (galvanic cloud_call.dart:124; region functions/src/node/index.ts:19; project .firebaserc). */
  functionsBase: string;
  /** The hosted sign-in page, query c=<challenge> (galvanic firebase.json:23, hosting/mcp-signin/challenge.mjs). */
  signinPage: string;
  /** The Firebase web config holding the web API key (hosting/mcp-signin/app.mjs:51). */
  webConfig: string;
  /** Firebase Auth REST: accounts:signInWithCustomToken. */
  identityToolkit: string;
  /** Firebase Auth REST: token (refresh). */
  secureToken: string;
  /** Relay REST, /device/<id>/... (galvanic telemetry_api.dart:7). */
  relayBase: string;
  /** Relay WebSocket, /boat/<uuid>/mqtt (galvanic mqtt_client.dart:826). */
  relayWsBase: string;
  /** Galvanic Works Open-Meteo origin (galvanic open_meteo_config.dart:13-17). */
  weatherBase: string;
}

export const PRODUCTION_ENDPOINTS: Readonly<Endpoints> = Object.freeze({
  functionsBase: 'https://europe-west1-galvanicworks-d501f.cloudfunctions.net/',
  signinPage: 'https://galvanicworks-d501f.firebaseapp.com/mcp-signin',
  webConfig: 'https://galvanicworks-d501f.firebaseapp.com/__/firebase/init.json',
  identityToolkit: 'https://identitytoolkit.googleapis.com/v1/',
  secureToken: 'https://securetoken.googleapis.com/v1/',
  relayBase: 'https://relay.galvanicworks.com',
  relayWsBase: 'wss://relay.galvanicworks.com',
  weatherBase: 'https://weather.galvanicworks.com',
});
