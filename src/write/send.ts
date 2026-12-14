// Doc 0132 WP-C6: how long a command tool waits, after its write, for the
// Voice's refusal of it: the app's write-ack wait, 5 s
// (galvanic mqtt_service.dart:2571 sendCaptainConfigUpdateConfirmed and
// :2642 sendVoiceMessagesConfirmed, `timeout = const Duration(seconds: 5)`).
// The same wait bounds the U-proof retry (a live /status after publish_status).
//
// Author: Piero Zucchelli

export const WRITE_ACK_WAIT_MS = 5000;
