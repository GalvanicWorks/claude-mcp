// Doc 0132 WP-C6: how long a command tool waits, after its write, for the
// Voice's refusal of it: the app's write-ack wait, 5 s
// (galvanic mqtt_service.dart:2580 sendCaptainConfigUpdateConfirmed, :2613
// sendAlertAckConfirmed, :2651 sendVoiceMessagesConfirmed, :2691
// sendCaptainHatConfirmed, `timeout = const Duration(seconds: 5)`); also the
// command tools' wait for those four replies and for a refusal (W4 P1).
// The same wait bounds the U-proof retry (a live /status after publish_status).
//
// Author: Piero Zucchelli

export const WRITE_ACK_WAIT_MS = 5000;
