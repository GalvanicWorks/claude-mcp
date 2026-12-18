# Galvanic Voice MCP connector: what the read tools return

Every read tool returns the master Voice's own JSON, unchanged. This page gives each field's meaning, unit and absence
rule. Each row cites the firmware source the meaning is read from (path in the `galvanicvoice-firmware` repository). The wire formats are append-only: a newer Voice can add fields, and an older one can lack some.

## General rules

| Field | Meaning and unit | Source |
|---|---|---|
| `null` | not measured or not available; never a measured 0 | include/galvanicvoice/navigation/mqtt_nav_output.h:9 |
| times (`ts`, `*_ts`, `timestamp`, `*_ms`) | Unix epoch milliseconds, unless a row says otherwise | include/galvanicvoice/telemetry/telemetry_types.h:88 |
| `received_ms`, `retained` (connector) | when the connector received the message; whether the broker sent it as retained | src/tools/read.ts:5 |
| telemetry topic life | live telemetry topics expire after 30 s | services/network/mqtt_client.h:754 |
| feed staleness | a fast feed is stale after 5 s, a default one after 60 s, a slow one after 180 s | include/galvanicvoice/common/nmea_types.h:24 |
| `+` in a filter | matches one level: right after `gw/v1/` it is the Voice id (a per-Voice topic arrives once per Voice of the boat); in `crew/+/` the crew id; in `nav/collision/+` the MMSI | src/tools/read.ts:21 |

## boat_live

Filters: `gw/v1/+/nav/state`, `gw/v1/+/nmea/129025`, `gw/v1/+/nmea/129026`, `gw/v1/+/nmea/128267`,
`gw/v1/+/nmea/130306`, `gw/v1/+/input/nmea/engine`, `gw/v1/+/input/nmea/battery`, `gw/v1/+/input/nmea/fluid`,
`gw/v1/nav/ais_tracks`, `gw/v1/+/nav/ais_tracks`.

### `gw/v1/<voice>/nav/state` (one per Voice)

| Field | Meaning and unit | Source |
|---|---|---|
| `vessel_state` | HARBOUR, ANCHORED, UNDERWAY_MOTOR, UNDERWAY_SAIL, MOTORSAILING, UNKNOWN | include/galvanicvoice/common/navigation_types.h:103 |
| `lat`, `lon` | WGS84 degrees; null with no fix | include/galvanicvoice/common/nmea_types.h:96 |
| `sog_kn` | speed over ground, knots | include/galvanicvoice/common/nmea_types.h:199 |
| `cog_deg` | course over ground, degrees true, 0-360 | include/galvanicvoice/common/nmea_types.h:201 |
| `hdg_deg`, `hdg_ts` | heading, degrees true; null if unknown; time of the last heading | include/galvanicvoice/common/nmea_types.h:202 |
| `aws_kn`, `awa_deg` | apparent wind speed, knots; apparent wind angle 0-360 from the bow | include/galvanicvoice/common/nmea_types.h:298 |
| `tws_kn`, `twa_deg` | true wind speed, knots; true wind angle −180..180 from the bow, negative = port | include/galvanicvoice/navigation/true_wind_apply.h:77 |
| `twd_deg` | true wind direction, 0-360 compass bearing | include/galvanicvoice/common/nmea_types.h:305 |
| `wind_sustained_kn`, `wind_gust_kn` | WMO sustained wind (10-minute mean) and gust (peak 3-second mean), knots | include/galvanicvoice/common/navigation_types.h:256 |
| `wind_sustained_dir_deg` | circular mean of the true wind direction over the same 10 minutes | include/galvanicvoice/common/navigation_types.h:333 |
| `wind_sustained_aws_kn` | 10-minute mean of the apparent wind, knots; absent or null = not measured | include/galvanicvoice/common/navigation_types.h:266 |
| `wind_ts` | time of the last wind frame (PGN 130306) | include/galvanicvoice/common/nmea_types.h:300 |
| `depth_m` | depth, metres | include/galvanicvoice/common/nmea_types.h:307 |
| `depth_ts`, `depth_frame_ts` | last valid depth; last depth frame of any value (sounder alive) | include/galvanicvoice/common/nmea_types.h:309 |
| `heel_deg`, `heel_ts` | heel from upright, degrees (filtered roll minus the learned datum); null 5 s after the last roll | include/galvanicvoice/common/navigation_types.h:274 |
| `underway_assumed` | under way entered with no engine information | include/galvanicvoice/common/navigation_types.h:287 |
| `tw_state` | why true wind is or is not present: ok, no_wind, no_heading, no_speed | include/galvanicvoice/common/navigation_types.h:236 |
| `state_declared` | the state was declared by the crew with no fresh fix | include/galvanicvoice/common/navigation_types.h:293 |
| `compass_ts` | time of the last raw compass frame (PGN 127250) | include/galvanicvoice/common/navigation_types.h:298 |
| `entered_by_move` | under way was entered from UNKNOWN by a measured move of more than 75 m | include/galvanicvoice/common/navigation_types.h:303 |
| `pos_age_ms` | age of the last usable fix, ms; present only with a fix | include/galvanicvoice/common/navigation_types.h:311 |
| `gps_warmup_age_ms` | age of the newest GPS frame during boot warm-up, ms; only with no fix | include/galvanicvoice/common/navigation_types.h:320 |
| `threats[]` | up to 5 AIS threats: `mmsi`, `cpa_nm`, `tcpa_min`, `distance_nm`, `bearing_deg` (only when finite), `cpa_bearing_deg`, `past_cpa`, `valid`, `provisional`, `updated_at`, `obs_age_ms` | include/galvanicvoice/common/navigation_types.h:330 |
| `polar_hours` | hours of polar data collected | include/galvanicvoice/common/navigation_types.h:339 |
| `ts`, `seq` | position time; publish sequence number | include/galvanicvoice/navigation/mqtt_nav_output.h:198 |
| `depth_soundings` | soundings replaced since the last publish, oldest first; on this per-Voice topic only | services/navigation/main.cpp:2690 |

### `gw/v1/<voice>/nmea/129025`, `/129026`, `/128267`, `/130306`

| Field | Meaning and unit | Source |
|---|---|---|
| 129025 `lat`, `lon` | position, WGS84 degrees (Kalman-filtered) | include/galvanicvoice/network/mqtt_serialize.h:1436 |
| 129026 `sog_kn`, `cog_deg` | speed and course over ground; not sent while the position is stale | services/network/sensor_publisher.cpp:177 |
| 128267 `depth_m` | depth, metres; sent only while a valid depth > 0 is fresh | services/network/sensor_publisher.cpp:198 |
| 128267 `offset_m` | always 0: transducer offset not available | services/network/sensor_publisher.cpp:199 |
| 130306 `speed_kn`, `angle_deg` | APPARENT wind speed, knots, and angle, degrees; sent only while the wind is fresh | services/network/sensor_publisher.cpp:155 |

### `gw/v1/<voice>/input/nmea/engine`

| Field | Meaning and unit | Source |
|---|---|---|
| `rpm`, `rpm_available` | engine speed, rpm; 0 when `rpm_available` is false | services/nmea/main.cpp:3900 |
| `running` | rpm above 200 | services/nmea/main.cpp:3904 |
| `coolant_temp_c`, `oil_temp_c` | °C | include/galvanicvoice/ipc/mqtt_nmea_topics.h:363 |
| `oil_pressure_kpa`, `alternator_v`, `fuel_rate_lph` | kPa; volts; litres per hour | include/galvanicvoice/ipc/mqtt_nmea_topics.h:363 |
| `total_hours`, `hours_valid` | engine hours in whole hours (PGN 127489); `hours_valid` false = never reported, and `total_hours` then reads 0 | include/galvanicvoice/ipc/mqtt_nmea_topics.h:382 |
| `overtemp`, `low_oil` | engine status bits 0x02 and 0x04 | services/nmea/main.cpp:4055 |
| `rpm_at_oil_sample`, `oil_sample_seq` | rpm when the oil pressure was sampled; sample counter | include/galvanicvoice/common/nmea_types.h:586 |
| `nmea_src`, `instance`, `ts` | bus source address; engine instance; time | include/galvanicvoice/ipc/mqtt_nmea_topics.h:363 |

### `gw/v1/<voice>/input/nmea/battery`

| Field | Meaning and unit | Source |
|---|---|---|
| `voltage_v`, `current_a`, `ripple_v` | volts; amperes (positive = charging); ripple volts | services/nmea/battery_decode.h:60 |
| `charging` | current above 0 | services/nmea/battery_decode.h:76 |
| `temperature_c` | °C | services/nmea/battery_decode.h:75 |
| `soc_pct`, `soh_pct` | state of charge (PGN 127506 only) and state of health, % | services/nmea/battery_decode.h:60 |
| `time_remaining_min`, `capacity_ah` | minutes; remaining capacity, Ah | services/nmea/battery_decode.h:60 |
| `dc_type` | 0 battery, 1 alternator, 2 convertor, 3 solar, 4 wind; null when absent | services/nmea/battery_decode.h:16 |
| `pgn`, `identified`, `role` | source PGN; present (true) only when identified; role of the bank | include/galvanicvoice/ipc/mqtt_nmea_topics.h:454 |
| freshness | each part is null once older than 180 s | services/nmea/battery_decode.h:35 |

### `gw/v1/<voice>/input/nmea/fluid`

| Field | Meaning and unit | Source |
|---|---|---|
| `type` | 0 FUEL, 1 FRESH_WATER, 2 GRAY_WATER, 3 LIVE_WELL, 4 OIL, 5 BLACK_WATER, 6 BILGE, 255 UNKNOWN | include/galvanicvoice/common/nmea_types.h:492 |
| `instance` | tank instance | include/galvanicvoice/ipc/mqtt_nmea_topics.h:482 |
| `level_pct`, `level_valid` | level, %; `level_valid` false = not available, never 0 | include/galvanicvoice/ipc/mqtt_nmea_topics.h:482 |
| `capacity_l` | litres | include/galvanicvoice/ipc/mqtt_nmea_topics.h:482 |

### `gw/v1/nav/ais_tracks` and `gw/v1/<voice>/nav/ais_tracks`

| Field | Meaning and unit | Source |
|---|---|---|
| `targets[]`, `count`, `ts` | targets sorted by time to closest approach, then by distance at it | include/galvanicvoice/navigation/mqtt_nav_output.h:711 |
| `mmsi`, `name`, `ship_type`, `nav_status` | AIS identity and status codes | include/galvanicvoice/navigation/mqtt_nav_output.h:878 |
| `lat`, `lon`, `sog_kn`, `cog_deg`, `pos_age_ms` | target position, speed (knots), course (degrees true), age of the position (ms) | include/galvanicvoice/navigation/mqtt_nav_output.h:880 |
| `cpa_nm`, `tcpa_min`, `cpa_valid` | closest approach, nautical miles; time to it, minutes | include/galvanicvoice/navigation/mqtt_nav_output.h:881 |
| `cpa_provisional` | always false on this topic | include/galvanicvoice/navigation/mqtt_nav_output.h:847 |
| `cpa_bearing_deg`, `encounter_type`, `colreg_status` | only when TCPA ≤ 60 min or range ≤ 30 NM; `colreg_status` UPPERCASE here | include/galvanicvoice/navigation/ais_target.h:627 |

## boat_safety

Filters: `gw/v1/+/state/alerts`, `gw/v1/+/nav/collision/+`, `gw/v1/+/nav/coastline`, `gw/v1/nav/anchor`,
`gw/v1/nav/anchor_predict`.

| Field | Meaning and unit | Source |
|---|---|---|
| alerts `l3_code`, `message` | alert code and its text | include/galvanicvoice/alert/mqtt_alert_output.h:200 |
| alerts `category` | A helm only, B all units, C all units and remote | include/galvanicvoice/alert/mqtt_alert_output.h:200 |
| alerts `state`, `severity` | ACTIVE or ACKNOWLEDGED; CAUTION, WARNING, ALARM, EMERGENCY | include/galvanicvoice/alert/alert_fsm.h:150 |
| alerts `triggered_at` | epoch ms | include/galvanicvoice/alert/mqtt_alert_output.h:200 |
| alerts `distance_nm`, `bearing_deg`, `cpa_nm`, `tcpa_min`, `target_lat`, `target_lon`, `target_mmsi` | context of the alert; 0 = not set | include/galvanicvoice/alert/alert_fsm.h:84 |
| collision `alert_level`, `qualifier` | `alert_level` safe, caution, warning, alarm, emergency; `qualifier` none, commercial, high_speed, commercial_high_speed | services/network/sensor_publisher.cpp:641 |
| collision `colreg_status` | lowercase on this topic | include/galvanicvoice/network/mqtt_serialize.h:1743 |
| collision `current{}` | `cpa_nm`, `tcpa_min`, `cpa_valid`, `cpa_provisional`, `bearing_deg`, `cpa_bearing_deg`, `distance_nm`, `target_sog_kn`, `target_cog_deg`, `target_heading_deg`, `length_m`, `beam_m`, `nav_status`, `rot_deg_min` (degrees per minute) | include/galvanicvoice/network/mqtt_serialize.h:1767 |
| collision `own{}` | own `cog_deg`, `sog_kn` | include/galvanicvoice/network/mqtt_serialize.h:1771 |
| collision `action` | null, or `{direction, degrees, expected_cpa_nm, expected_tcpa_min}` | include/galvanicvoice/network/mqtt_serialize.h:1756 |
| coastline `zone` | OFFSHORE, TERRITORIAL, COASTAL, COAST_PROXIMITY, UNKNOWN (thresholds 12, 3, 0.162 NM) | include/galvanicvoice/navigation/coastline_engine.h:880 |
| coastline `distance_nm`, `bearing_deg` | to the nearest coast | include/galvanicvoice/navigation/mqtt_nav_output.h:938 |
| coastline `beyond_search_radius` | true: `distance_nm` is the search radius and the bearing is null | include/galvanicvoice/navigation/mqtt_nav_output.h:938 |
| anchor `mode` | INACTIVE, DETECTING, ANCHORED, BUOY, RETRIEVING | include/galvanicvoice/common/anchor_types.h:31 |
| anchor `anchor_lat/lon`, `anchor_recorded_*`, `anchor_estimate_*` | fused estimate; deploy point; estimate; null until recorded | include/galvanicvoice/ipc/anchor_messages.h:81 |
| anchor `radius_m` | position uncertainty, metres | include/galvanicvoice/ipc/anchor_messages.h:91 |
| anchor `swing_radius_m`, `chain_m`, `depth_m`, `current_depth_m` | metres; session depth; live depth | include/galvanicvoice/navigation/mqtt_nav_output.h:466 |
| anchor `distance_m`, `bearing_deg` | from the boat to the anchor | include/galvanicvoice/navigation/mqtt_nav_output.h:469 |
| anchor `drag`, `drag_distance_m`, `drag_rate_m_min` | drag record: metres, metres per minute; emergency above 1 m/min | services/navigation/main.cpp:5515 |
| anchor `wind_warning_kn`, `wind_alarm_kn`, `current_wind_kn`, `wind_sustained_kn`, `wind_gust_kn` | knots | include/galvanicvoice/navigation/mqtt_nav_output.h:470 |
| anchor `state`, `detection`, `session_id` | committed or building; engine_sog_zero, stationary or manual; 0 = no session | include/galvanicvoice/navigation/mqtt_nav_output.h:477 |
| anchor `buoy{}`, `est[]`, `alarms{}` | buoy data; estimates (`sa`, `sb` 1σ metres, `th` degrees); alarm settings | include/galvanicvoice/navigation/mqtt_nav_output.h:554 |
| anchor_predict | `{lat, lon, reach_m, valid:true}` or `{valid:false}` | services/navigation/main.cpp:3542 |

## boat_crew

Filters: `gw/v1/crew/roster`, `gw/v1/crew/watch_schedule`, `gw/v1/crew/watch_state`, `gw/v1/+/reminder/state`,
`gw/v1/crew/+/fatigue`, `gw/v1/crew/+/fatigue/history`, `gw/v1/nav/motion_exposure`.

| Field | Meaning and unit | Source |
|---|---|---|
| roster `id`, `name` | member id; first name only | lib/crew/crew_mqtt_handler.cpp:1062 |
| roster `role` | captain, crew, passenger, child | include/galvanicvoice/crew/crew_types.h:35 |
| roster `bracelet_mac`, `cabin` | the member's Pulse bracelet; cabin | lib/crew/crew_mqtt_handler.cpp:1065 |
| roster `emergency_contact`, `medical_notes` | personal fields, as the crew entered them on the boat | lib/crew/crew_mqtt_handler.cpp:1067 |
| roster `watch_participation` | primary, backup, off | include/galvanicvoice/crew/crew_types.h:40 |
| roster `watch_modifier_h`, `presleep_hours` | hours | lib/crew/crew_mqtt_handler.cpp:1092 |
| roster `account_id`, `user_uuid`, `crew_pub`, `created_at`, `updated_at` | account links; times in epoch ms | lib/crew/crew_mqtt_handler.cpp:1072 |
| watch_schedule `generated_blocks[]` | `{crew_id, start, end, type, doubled_by?}`: `start`/`end` epoch ms; `type` watch, rest, on_call | lib/crew/crew_mqtt_handler.cpp:1294 |
| watch_schedule `night_*`, `solo_watch_h` | night window and reduction, solo watch hours, when set | lib/crew/crew_mqtt_handler.cpp:1206 |
| watch_state | `{active, reason, since}`: reason never_started, running, captain_stopped, anchored, harbour; `since` epoch ms | services/network/main.cpp:99 |
| reminder/state `layer` | 0 PASSIVE, 1 NUDGE (bracelet buzzes), 2 HELM_CAUTION, 3 HELM_WARNING | include/galvanicvoice/crew/watch_reminder.h:138 |
| fatigue `fatigue_bac` | blood-alcohol-equivalent %: 0.05 impairment onset, 0.08 severe | include/galvanicvoice/crew/fatigue_engine.h:47 |
| fatigue schema 2 (`hours_awake`, `is_sleeping`, `circadian`, `day_factor`, `sea_quality`, …) | the model's inputs; schema 5 carries only the core fields | lib/crew/crew_publisher.cpp:217 |
| fatigue/history | `{interval_min:15, points[{t, fatigue}]}` | lib/crew/crew_publisher.cpp:634 |
| motion_exposure `provenance`, `coverage`, `reason` | where the figure comes from and how much of the window had data | include/galvanicvoice/ipc/mqtt_motion_carrier_topics.h:209 |
| motion_exposure `<stat>_median`, `_spread`, `_n` | per-statistic median, spread and count over the bracelets; statistics as in `motion_window` below | include/galvanicvoice/ipc/mqtt_motion_carrier_topics.h:151 |
| motion_exposure `label` | calm, moderate, rough, storm, or null; crew motion of this hull, not sea state | include/galvanicvoice/motion/motion_exposure_carrier.h:158 |
| motion_exposure `polar_magnitude` | always null | include/galvanicvoice/ipc/mqtt_motion_carrier_topics.h:190 |

## boat_plan

Filters: `gw/v1/nav/waypoints`, `gw/v1/nav/routes`.

| Field | Meaning and unit | Source |
|---|---|---|
| waypoints `id`, `name`, `lat`, `lon`, `icon`, `notes` | WGS84 degrees | include/galvanicvoice/navigation/mqtt_nav_output.h:1253 |
| waypoints `source`, `crew_name`, `event_time` | user or mob; for a MOB mark, the crew member and the time (epoch ms) | include/galvanicvoice/navigation/mqtt_nav_output.h:1256 |
| waypoints `created_at` | epoch ms | include/galvanicvoice/navigation/mqtt_nav_output.h:1257 |
| routes `xte_tolerance_pct` | a FRACTION of the active leg's length (default 0.05 = 5 %), not a percentage | include/galvanicvoice/db/vessel_db.h:537 |

## boat_performance

Filters: `gw/v1/vessel/sail_inventory`, `gw/v1/vessel/sailing_state`, `gw/v1/nav/polar/filter`; REST
`/api/v1/polar/heatmap` and `/api/v1/telemetry/polar`, each `{status, body}`.

| Field | Meaning and unit | Source |
|---|---|---|
| sailing_state `sail_config` | sail bitmask (bits from sail_inventory) | include/galvanicvoice/navigation/boat_polar_state.h:882 |
| sailing_state `source`, `detected` | auto or crew; sailing, motorsailing, motoring, unknown | include/galvanicvoice/navigation/boat_polar_state.h:887 |
| sailing_state `engine_on`, `engine_source`, `engine_mode`, `speed_source` | true, false or null; where engine state comes from; stw or sog | include/galvanicvoice/navigation/boat_polar_state.h:891 |
| polar/filter `mode`, `motor_filter` | true_wind or apparent_wind; the motoring filter | include/galvanicvoice/navigation/boat_polar_state.h:437 |
| sail_inventory | `sails[{bit, name, enabled}]`, `presets[{name, config}]` | include/galvanicvoice/navigation/boat_polar_state.h:611 |
| heatmap `bins[]` | `{a, n, median_ratio, median_sog}`: angle bin, samples, median speed ratio, `median_sog` = ratio × tws_kn (default 12) | services/telemetry/https_server.cpp:2409 |
| heatmap `vmg_*` | VMG figures of the same bins | services/telemetry/https_server.cpp:2439 |
| heatmap empty | `{"status":"ok","data":null}` | services/telemetry/https_server.cpp:2367 |
| telemetry_polar | the `polar` rows of history_telemetry below, default window the last hour | services/telemetry/https_server.cpp:2579 |

## boat_topic

Any filter under `gw/v1/` or `galvanicvoice/`. The payload is the firmware's JSON for that topic. The tables on this
page cover the topics the other tools read.

## history_telemetry: `/api/v1/telemetry/{type}` and `/api/v1/telemetry/{type}/latest`

| Field | Meaning and unit | Source |
|---|---|---|
| query `from`, `to` | epoch ms; default the last hour | services/telemetry/https_server.cpp:2579 |
| query `limit`, `offset` | default 1000, clamped 1-10000; wind, position, environment, battery, engine, tank, system_metrics, bracelet and polar are downsampled into `limit` time buckets; ais per MMSI; motion_window, motion_hull_ref, bracelet_sleep, zonewalk, coverage and reception are not downsampled and ignore `limit` | services/telemetry/https_server.cpp:3166 |
| window too large | 400 `{"error":"window_too_large","max_window_ms","requested_ms"}` | services/telemetry/https_server.cpp:787 |
| range answer | `{type, data[], count, from, to, status:"complete"}` | services/telemetry/https_server.cpp:3661 |
| `/latest` answer | `{type, data or null, status:"complete"}` | services/telemetry/https_server.cpp:3685 |
| wind `speed_kn`, `direction_deg` | APPARENT wind, knots; apparent angle 0-360 | include/galvanicvoice/telemetry/telemetry_types.h:51 |
| wind `gust_kn` | maximum over the last 3 s, knots | include/galvanicvoice/telemetry/telemetry_types.h:53 |
| wind `tws_kn`, `twa_deg`, `twd_deg` | true wind: knots; angle −180..180, negative = port; direction 0-360 | include/galvanicvoice/telemetry/telemetry_types.h:54 |
| wind `sustained_kn`, `wmo_gust_kn` | WMO 10-min mean and peak 3-s mean, knots; null on older records | include/galvanicvoice/telemetry/telemetry_types.h:57 |
| position `lat`, `lon` | WGS84 degrees | include/galvanicvoice/telemetry/telemetry_types.h:89 |
| position `sog`, `cog` | knots; degrees (no unit suffix) | include/galvanicvoice/telemetry/telemetry_types.h:90 |
| position `depth_m`, `heading` | below the transducer, metres; true heading, degrees | include/galvanicvoice/telemetry/telemetry_types.h:91 |
| position `roll` | the heel, degrees; null unless measured; not in `/latest` | services/telemetry/https_server.cpp:3226 |
| environment `air_temp_c`, `water_temp_c`, `pressure_hpa`, `humidity_pct` | °C, °C, hPa, % | services/telemetry/https_server.cpp:3249 |
| battery `bank_id`, `voltage_v`, `current_a`, `soc_pct` | bank 0-7; V; A; % | include/galvanicvoice/telemetry/telemetry_types.h:217 |
| engine `engine_id` | 0 main, 1 aux, 2 genset | include/galvanicvoice/telemetry/telemetry_types.h:245 |
| engine `rpm`, `coolant_temp_c`, `oil_pressure_kpa`, `hours`, `fuel_rate_lph` | rpm; °C; kPa; hours (decimal); L/h | services/telemetry/https_server.cpp:3285 |
| engine `oil_temp_c` | °C; an exact 0.0 means absent on records written before oil temperature was stored | include/galvanicvoice/telemetry/telemetry_types.h:238 |
| tank `tank_id`, `level_pct`, `capacity_l` | tank 0-7; %; litres | include/galvanicvoice/telemetry/telemetry_types.h:200 |
| tank `tank_type` | the live fluid `type` code stored unchanged: 0 fuel, 1 fresh water, 2 grey water, 3 live well, 4 oil, 5 black water, 6 bilge, 255 unknown (the struct comment lists only 0-3) | include/galvanicvoice/telemetry/mqtt_telemetry_input.h:369 |
| ais `mmsi`, `lat`, `lon`, `sog`, `cog`, `name` | target; knots; degrees; downsampled per MMSI | services/telemetry/https_server.cpp:3315 |
| system_metrics (a range answers type `metrics`, `/latest` answers `system_metrics`; rows keyed `ts`) | see the rows below | services/telemetry/https_server.cpp:3357 |
| metrics `power_mw`, `voltage_mv` | milliwatts; the 5 V rail in millivolts | services/telemetry/https_server.cpp:3362 |
| metrics `temperature_mc` | CPU temperature in milli-°C | services/telemetry/https_server.cpp:3363 |
| metrics `cpu_pct` | TENTHS of a percent | services/telemetry/https_server.cpp:3365 |
| metrics `mem_used_pct`, `disk_used_pct` | PER-MILLE despite the name | services/telemetry/https_server.cpp:3366 |
| metrics `disk_writes_kb` | KB written since boot | include/galvanicvoice/telemetry/telemetry_types.h:299 |
| metrics `ambient_light` | raw light-sensor reading; null when no reading succeeded | include/galvanicvoice/telemetry/telemetry_types.h:300 |
| polar `lat_x10000`, `lon_x10000` | degrees × 10000 | include/galvanicvoice/telemetry/telemetry_types.h:124 |
| polar `twa_deg`, `awa_deg` | −180..180; null when wind was not measured | include/galvanicvoice/telemetry/telemetry_types.h:126 |
| polar `tws_kn_x10`, `sog_kn_x10`, `aws_kn_x10` | knots × 10 | include/galvanicvoice/telemetry/telemetry_types.h:127 |
| polar `stw_kn_x10` | knots × 10; −1 = no speed log | include/galvanicvoice/telemetry/telemetry_types.h:129 |
| polar `heel_deg_x10` | degrees × 10, positive = starboard; null unless measured | include/galvanicvoice/telemetry/telemetry_types.h:132 |
| polar `rpm` | engine rpm DIVIDED BY 10 | include/galvanicvoice/telemetry/telemetry_types.h:133 |
| polar `sail_config` | sail bitmask | include/galvanicvoice/telemetry/telemetry_types.h:134 |
| polar `depth_dm` | decimetres | include/galvanicvoice/telemetry/telemetry_types.h:135 |
| polar `sea_state` | crew motion exposure, raw 0-20 (× 0.5 = 0-10), dimensionless, not wave height; null when not measured | include/galvanicvoice/telemetry/telemetry_types.h:142 |
| bracelet `mac`, `rssi` | Pulse bracelet; dBm, null when unknown | services/telemetry/https_server.cpp:355 |
| bracelet `battery_pct`, `temperature_c` | %; °C; null on rows with no payload claim | services/telemetry/https_server.cpp:359 |
| bracelet `accel_x/y/z` | raw accelerometer; null unless valid | services/telemetry/https_server.cpp:362 |
| bracelet `observer_score`, `observer_is_sleeping` | retired: null on rows since 23 Oct 2026 | services/telemetry/https_server.cpp:369 |
| bracelet `source_unit` | the publishing Voice's NNNN, or null | services/telemetry/https_server.cpp:389 |
| bracelet_sleep `is_sleeping`, `since_ms` | the boat's sleep verdict for the bracelet; epoch ms of the last change; null when unknown | include/galvanicvoice/telemetry/bracelet_sleep_record.h:160 |
| bracelet_sleep `log10_qe_median` | 90-min median of log10 q_e (rows since 23 Oct 2026) | include/galvanicvoice/telemetry/bracelet_sleep_record.h:166 |
| bracelet_sleep `score`, `observer_samples` | 0-100 % score and sample count of older rows; null on newer rows | include/galvanicvoice/telemetry/bracelet_sleep_record.h:163 |
| bracelet_sleep `observer_id` | the Voice that computed the verdict | include/galvanicvoice/telemetry/bracelet_sleep_record.h:169 |
| bracelet_sleep `reason` | no_observer (the boat had no verdict) or no_claim (nothing written); only when there is no verdict | include/galvanicvoice/telemetry/bracelet_sleep_record.h:188 |
| motion_window `timestamp`, `mono_end_ms` | window close: epoch ms (archive only) and monotonic ms (authoritative) | include/galvanicvoice/telemetry/telemetry_types.h:501 |
| motion_window `source_device_id`, `mac`, `n_admitted` | publishing Voice; Pulse bracelet; samples admitted | include/galvanicvoice/telemetry/telemetry_types.h:505 |
| motion_window `sum_ux…t_yz`, `m_sum_mean`, `m_sum_m2` | additive sums of the unit gravity vector and its tensor; Welford mean and M2 of the acceleration magnitude | include/galvanicvoice/telemetry/telemetry_types.h:509 |
| motion_window `lambda1..3` | eigenvalues of the orientation tensor (sum 1), dimensionless | include/galvanicvoice/motion/orientation_stats.h:424 |
| motion_window `r_bar` | resultant length ‖Σu‖/n, dimensionless | include/galvanicvoice/motion/orientation_stats.h:416 |
| motion_window `theta95_deg`, `theta_max_deg` | 95th percentile and maximum of the angle from the window's mean gravity direction, degrees | include/galvanicvoice/motion/orientation_stats.h:529 |
| motion_window `cv_m`, `m_mean_lsb` | coefficient of variation of the acceleration magnitude (dimensionless); its mean in raw accelerometer LSB | include/galvanicvoice/motion/orientation_stats.h:432 |
| motion_window `tilt_tz_s` | mean zero-crossing period of the tilt series, seconds | include/galvanicvoice/motion/orientation_stats.h:519 |
| motion_window `spectral_c` | reserved, null in this build | include/galvanicvoice/motion/orientation_stats.h:376 |
| motion_window `rho_best`, `gram_d_best` | best pairwise r and best pairwise D between bracelets; null with one bracelet; meaning not documented in the firmware beyond that | include/galvanicvoice/telemetry/telemetry_types.h:520 |
| motion_window `window_ms`, `span_ms`, `max_gap_ms`, `hold_remaining_s`, `n_slots_filled` | window length (120000 ms); span of admitted samples; largest gap; hold left; slots filled of 120 | include/galvanicvoice/telemetry/telemetry_types.h:523 |
| motion_window `n_inv_gate`, `n_inv_window`, `n_rej_*` | samples outside the attitude cone; rejected samples by cause (invalid, hold, triple repeat, stale slot, clipped) | include/galvanicvoice/telemetry/telemetry_types.h:528 |
| motion_window `verdict` | 0 undetermined, 1 hull-compatible, 2 worn hard, 3 worn soft | include/galvanicvoice/telemetry/telemetry_types.h:536 |
| motion_window `state` | 0 bootstrap, 1 eligible, 2 excluded, 3 stale | include/galvanicvoice/telemetry/telemetry_types.h:538 |
| motion_window `gate_flags` | b0 theta95, b1 lambda3, b2 sigma_m, b3 "C"; b3 meaning not documented in the firmware | include/galvanicvoice/telemetry/telemetry_types.h:540 |
| motion_window `soft_bounds_present`, `n_eligible`, `boot_flags` | 0 in this build (meaning not documented in the firmware beyond that); eligible bracelets; b0 clock stepped, b1 time reliable | include/galvanicvoice/telemetry/telemetry_types.h:541 |
| motion_hull_ref `timestamp`, `mono_slot0_ms` | slot 0: epoch ms (archive only); monotonic ms (the anchor) | include/galvanicvoice/telemetry/telemetry_types.h:565 |
| motion_hull_ref `source_device_id`, `slot_ms`, `n_slots` | publishing Voice; 1000 ms slots; 120 slots | include/galvanicvoice/telemetry/telemetry_types.h:567 |
| motion_hull_ref `n_contributing`, `n_registered` | eligible bracelets in the median; bracelets registered | include/galvanicvoice/telemetry/telemetry_types.h:570 |
| motion_hull_ref `filled_mask[4]` | 128 bits, bit k set = slot k has data | include/galvanicvoice/telemetry/telemetry_types.h:572 |
| motion_hull_ref `g_ratio[120]`, `tilt_deg[120]` | per slot: acceleration magnitude / its mean; tilt from the mean direction, degrees; null where unfilled | include/galvanicvoice/telemetry/telemetry_types.h:573 |
| zonewalk `timestamp`, `mono_ms`, `boot_id_hash` | event: epoch ms (meaningful only if wall_clock_reliable or corrected); monotonic ms; boot id hash (0 unknown) | include/galvanicvoice/telemetry/telemetry_types.h:862 |
| zonewalk `observer_id`, `row_kind` | recording Voice; 0 advert, 1 place flag, 2 walk armed, 3 walk disarmed | include/galvanicvoice/telemetry/telemetry_types.h:877 |
| zonewalk `mac`, `place_id`, `rssi` | bracelet (advert rows only); place in force (null before the first tap); advert level dBm (null otherwise) | include/galvanicvoice/telemetry/zonewalk_record.h:333 |
| zonewalk `wall_clock_reliable`, `wall_clock_corrected`, `reason` | clock state; no_claim when nothing wrote the row | include/galvanicvoice/telemetry/zonewalk_record.h:352 |
| coverage `timestamp`, `mono_start_ms`, `boot_id_hash` | bucket start (bucket = 64 × `t_mob_ms`): epoch ms; monotonic ms; boot | include/galvanicvoice/telemetry/telemetry_types.h:1009 |
| coverage `mac`, `unit_kind`, `unit_id`, `obs_id` | Pulse bracelet; 0 Voice, 1 phone observer; Voice NNNN or null; phone id or null | include/galvanicvoice/telemetry/coverage_record.h:534 |
| coverage `bin_mask`, `sole_mask` | 16 hex digits: bit c = slot c covered; covered by this unit alone (null on `/latest`) | include/galvanicvoice/telemetry/coverage_record.h:544 |
| coverage `receptions`, `t_mob_ms` | accepted receptions in the bucket for this unit; slot length T, ms | include/galvanicvoice/telemetry/telemetry_types.h:1015 |
| coverage `rssi_best`, `rssi_median` | dBm; null when unknown | include/galvanicvoice/telemetry/coverage_record.h:550 |
| coverage `wall_clock_reliable`, `t_changed`, `partial` | clock state; T changed in the bucket; bucket not closed normally | include/galvanicvoice/telemetry/telemetry_types.h:1032 |
| coverage `names` | last name parts held for each phone in the rows | services/telemetry/https_server.cpp:3614 |
| reception `timestamp`, `mono_start_ms`, `boot_id_hash`, `duration_ms` | minute start: epoch ms, monotonic ms; boot; the minute's real length | include/galvanicvoice/telemetry/telemetry_types.h:1084 |
| reception `mac`, `unit_kind`, `unit_id`, `obs_id` | Pulse bracelet; 0 Voice, 1 phone, 2 the boat (all listeners); Voice NNNN or null; phone id or null | include/galvanicvoice/telemetry/telemetry_types.h:1109 |
| reception `receptions` | packets the listener received in the minute; null when not counted | include/galvanicvoice/telemetry/telemetry_types.h:1059 |
| reception `longest_silence_ms` | oldest the last reception got during the minute, ms; null when not measured | include/galvanicvoice/telemetry/telemetry_types.h:1064 |
| reception `rssi_median`, `rssi_best`, `wall_clock_reliable`, `partial` | dBm (null when none); clock state; minute cut short | include/galvanicvoice/telemetry/reception_record.h:148 |
| reception `names` | as for coverage | services/telemetry/https_server.cpp:3645 |

## history_track: `/api/v1/track`

| Field | Meaning and unit | Source |
|---|---|---|
| answer | `{type:"position", data[], count, from, to, status}` | include/galvanicvoice/telemetry/merged_track.h:698 |
| `timestamp`, `lat`, `lon`, `sog`, `cog`, `depth_m`, `heading` | epoch ms; WGS84; knots; degrees; metres; true heading | include/galvanicvoice/telemetry/merged_track.h:549 |
| `pitch`, `roll`, `heave` | degrees; heel in degrees, null unless valid; metres | include/galvanicvoice/telemetry/telemetry_types.h:93 |
| `tws`, `twa`, `aws`, `awa`, `stw`, `heel`, `rpm`, `sail_config`, `sea_state` | the polar sample within ±5 s, DECODED: knots, degrees, real rpm, sea_state × 0.5 | include/galvanicvoice/telemetry/merged_track.h:158 |
| wind fallback | with no polar sample: `tws`, `twa`, `aws`, `awa` from the wind record within ±30 s; the performance fields null | include/galvanicvoice/telemetry/merged_track.h:167 |

## history_trips: `/api/v1/trip-sessions`

| Field | Meaning and unit | Source |
|---|---|---|
| `id`, `start_time`, `end_time` | epoch ms; `end_time` 0 = ongoing | services/telemetry/https_server.cpp:2899 |
| `start_lat/lon`, `end_lat/lon`, `start_stay_id`, `end_stay_id` | WGS84; the anchor sessions at either end | services/telemetry/https_server.cpp:2902 |
| stats `distance_nm`, `max_sog_kn`, `moving_time_s` | each key present only when measured | services/navigation/trip_session_stats.h:318 |
| stats `avg_sog_kn` | mean over moving time (> 0.5 kn) | services/navigation/trip_session_stats.h:184 |
| stats `engine_on_time_s`, `engine_on_time_s_<n>`, `engine_hours_delta`, `engine_hours_delta_<n>` | seconds; hours, the maximum over engines for the boat figure | services/navigation/trip_session_stats.h:329 |
| stats `avg_rpm`, `max_rpm`, `fuel_used_l` | rpm; litres | services/navigation/trip_session_stats.h:357 |
| stats `motoring_time_s`, `motoring_distance_nm`, `sailing_time_s` | engine on and in gear; over 0.5 kn with the engine off | services/navigation/trip_session_stats.h:362 |
| stats `avg_wind_kn`, `max_wind_kn`, `max_wind_dir_deg`, `typical_awd_deg` | true wind, knots; true wind direction at the maximum; `typical_awd_deg` is the circular mean of the apparent wind's compass direction (AWA + heading), degrees | services/navigation/trip_session_stats.h:368 |
| stats `_acc` | internal sums for resuming after a reboot; not a measurement | services/navigation/trip_session_stats.h:384 |

## history_anchorages: `/api/v1/anchor-sessions`

| Field | Meaning and unit | Source |
|---|---|---|
| `id`, `start_time`, `end_time`, `active` | epoch ms; `end_time` 0 = active | services/telemetry/https_server.cpp:2853 |
| `type` | ANCHOR, HARBOUR, FUEL | services/telemetry/https_server.cpp:2850 |
| `anchor_lat/lon`, `radius_m`, `chain_length_m` | WGS84; metres | services/telemetry/https_server.cpp:2857 |
| stats `max_wind_kn`, `engine_hours`, `drag_detected`, `drag_alarm_count`, `estimation_method` | true wind, knots; an engine counter reading | services/navigation/anchor_session_stats.h:13 |

## history_log_notes: `/api/v1/log-notes`

| Field | Meaning and unit | Source |
|---|---|---|
| `time` | epoch ms | services/telemetry/https_server.cpp:4272 |

## history_alerts: `/api/v1/alerts`

| Field | Meaning and unit | Source |
|---|---|---|
| query `status` | `unacknowledged` is the only special filter; default all | services/telemetry/https_server.cpp:2741 |
| query `limit`, `offset`, `from`, `priority` | default limit 100; `from` epoch ms | services/telemetry/https_server.cpp:2728 |
| `priority` | lowercase | include/galvanicvoice/db/vessel_db.h:200 |
| `state` | CLEARED, ACKNOWLEDGED, ACTIVE | include/galvanicvoice/db/vessel_db.h:199 |

## boat_instruments: `/api/v1/nmea/instruments`

| Field | Meaning and unit | Source |
|---|---|---|
| `instruments[]` | one per bus source address: `source_address`, `manufacturer_code`, `manufacturer_name`, `model_id`, `product_code`, `software_version`, `device_function`, `device_class`, `pgns[]` | services/telemetry/https_server.cpp:3066 |
| `pgns[]` | `pgn`, `name`, `known`, `message_count`, `first_seen`, `last_seen`, `data_length`, `instance`, `values{}` | services/telemetry/https_server.cpp:3107 |
| `first_seen`, `last_seen` | UNIX SECONDS, not ms | lib/nmea2000/pgn_collector.cpp:381 |
| `values{}` | last decoded value per field: raw × canboat Resolution + Offset, in the unit of that field's canboat definition (not in the response); canboat units are SI: angles in radians, speeds in m/s, temperatures in kelvin, pressures in pascal, durations in seconds (some fields are in degrees or %); lookups as their integer or string; "not available" codes omitted | lib/nmea2000/pgn_database.cpp:501 |
| `total_sources`, `total_pgns`, `total_messages` | counts | services/telemetry/https_server.cpp:3145 |

## maintenance_read: `/api/v1/maintenance/items` and `/api/v1/maintenance/events`

| Field | Meaning and unit | Source |
|---|---|---|
| `due_state` | ok, due_soon, overdue, unknown | include/galvanicvoice/db/vessel_db.h:1702 |
| `remaining_*` | the remaining amount on each of the item's 7 counters | include/galvanicvoice/db/vessel_db.h:1747 |
| `anchor` | rolling, seasonal, once | include/galvanicvoice/db/vessel_db.h:300 |
| `notify_level` | silent, notify, announce | include/galvanicvoice/db/vessel_db.h:312 |
| `counters_source` | bus_counter, voice_measured, none | include/galvanicvoice/db/vessel_db.h:402 |
| events | the item's done events | services/telemetry/https_server.cpp:4749 |

## message_list: `gw/v1/node/library` and `gw/v1/boat/node_storage`

| Field | Meaning and unit | Source |
|---|---|---|
| library `v`, `entries[]`, `boat_lang` | version 1; one entry per (id, lang); the language a Define must carry for a Speak to find it (absent when unset) | include/galvanicvoice/node/node_wire.h:142 |
| library `speak_options` | the Speak members the master understands beyond `id`/`target`: `parts`, `chime` (absent on older firmware) | include/galvanicvoice/node/node_wire.h `kSpeakOptions` |
| entry `id`, `lang`, `text`, `severity`, `target` | as defined | include/galvanicvoice/node/node_wire.h:150 |
| entry `expires_ms`, `defined_ms` | epoch ms; `expires_ms` only when set | include/galvanicvoice/node/node_wire.h:155 |
| entry `bytes`, `audio_sha256` | clip size in bytes; its SHA-256 | include/galvanicvoice/node/node_wire.h:156 |
| entry `kid` | the key id that signed the Define, or "unsigned" | lib/node/node_service.cpp:233 |
| entry `held_by[]` | the Voices that hold the clip, sorted | include/galvanicvoice/node/node_wire.h:159 |
| storage `library_bytes`, `entries` | bytes of the distinct clips; entry count | include/galvanicvoice/node/node_wire.h:229 |
| storage `cap_bytes`, `warn_percent` | present only when set | include/galvanicvoice/node/node_wire.h:233 |
| storage `near_full`, `full` | at or above warn_percent of the cap (needs both); at or above the cap | include/galvanicvoice/node/node_wire.h:239 |

## weather_forecast: `/v1/forecast` and `/v1/marine`; weather_catalogue: `/v1/catalogue`

| Field | Meaning and unit | Source |
|---|---|---|
| `forecast`, `marine` | `{status, body}` from the Galvanic Works weather origin; variable names and their meanings are Open-Meteo's | src/tools/weather.ts:37 |
| wind units, times | wind in m/s and times in UTC, as requested (`wind_speed_unit=ms`, `timezone=UTC`); other units as the origin returns them (Open-Meteo) | src/tools/weather.ts:17 |
| the app's variables | wind_speed_10m, wind_direction_10m, wind_gusts_10m, temperature_2m, pressure_msl, cloud_cover, precipitation; marine wave_height, wave_direction, wave_period | lib/features/weather/services/open_meteo_config.dart:30 |
| catalogue | `models[]`, `generated`, `origin`, `attribution` | lib/features/weather/models/weather_catalogue.dart:90 |
| catalogue model `kind` | forecast or marine, per row | lib/features/weather/models/weather_catalogue.dart:46 |
| catalogue model | `id`, `displayName`, `resolutionKm`, `resolutionDeg`, `maxHorizonHours`, `coverageDescription`, `marineModelId`, `coverage{minLat, maxLat, minLon, maxLon}` | lib/features/weather/models/weather_model_info.dart:79 |
