'use strict';

// GENERATO da ops/calib-telemetry/contract/traces-v1.schema.json con
// ops/calib-telemetry/contract/sync-schema.mjs. Non modificarlo a mano.
export const TRACES_V1_SCHEMA = Object.freeze({
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://subralabs.com/schemas/calib-traces-v1.json",
  "title": "RawTraceHeaderV1",
  "description": "JSON header of one part of a raw trace (POST /api/calib/v2/traces, docs/raw-traces.md). The part is binary: 20-byte prefix, this header, then the payload. Rules this schema cannot express, checked by page and server alike: `event` is null or a valid v2 event whose sid, type, board and fw equal sid, kind, board and fw here; part < parts; parts = max(1, ceil(reportsTotal / 12000)); reports = 12000 in every part but the last, which has the rest; pre <= reportsTotal; `start` is not null exactly when kind is quick; `notStarted` needs kind guided and a null event; `preflight` needs kind quick. No serial number, device identifier, free text or clock time.",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "v",
    "scope",
    "sid",
    "app",
    "board",
    "fw",
    "kind",
    "start",
    "trace",
    "part",
    "parts",
    "reports",
    "reportsTotal",
    "rowLen",
    "ordinal0",
    "pre",
    "markers",
    "irregular",
    "markersDropped",
    "irregularDropped",
    "badTimes",
    "end",
    "capped",
    "skipped",
    "event",
    "notStarted",
    "preflight"
  ],
  "properties": {
    "v": {
      "description": "Header version.",
      "type": "integer",
      "const": 1
    },
    "scope": {
      "description": "Version of the sharing description the person accepted.",
      "type": "integer",
      "minimum": 6,
      "maximum": 1000
    },
    "sid": {
      "description": "The v2 visit code: random, one per page load, never stored in the browser.",
      "type": "string",
      "pattern": "^[0-9a-f]{8}$"
    },
    "app": {
      "description": "Calendar date (YYYYMMDD) of the calibrator release.",
      "type": "integer",
      "minimum": 20260901,
      "maximum": 20991231
    },
    "board": {
      "enum": [
        "BDM-010",
        "BDM-020",
        "BDM-030",
        "BDM-040",
        "BDM-050",
        "BDM-060R",
        "BDM-060M",
        "BDM-060X",
        null
      ]
    },
    "fw": {
      "type": [
        "integer",
        "null"
      ],
      "minimum": 0,
      "maximum": 4294967295
    },
    "kind": {
      "enum": [
        "quick",
        "guided",
        "range"
      ]
    },
    "start": {
      "description": "How a Quick was started; null for the other kinds.",
      "enum": [
        "normal",
        "forced",
        "recovery",
        null
      ]
    },
    "trace": {
      "description": "Trace number in the visit.",
      "type": "integer",
      "minimum": 0,
      "maximum": 255
    },
    "part": {
      "type": "integer",
      "minimum": 0,
      "maximum": 18
    },
    "parts": {
      "type": "integer",
      "minimum": 1,
      "maximum": 19
    },
    "reports": {
      "description": "Regular reports (ID 0x01, rowLen bytes) in this part.",
      "type": "integer",
      "minimum": 0,
      "maximum": 12000
    },
    "reportsTotal": {
      "description": "Regular reports in the whole trace.",
      "type": "integer",
      "minimum": 0,
      "maximum": 225000
    },
    "rowLen": {
      "description": "Bytes of a regular report. 1 when the trace has none.",
      "type": "integer",
      "minimum": 1,
      "maximum": 64
    },
    "ordinal0": {
      "description": "Regular reports received since the page opened, before the first one of this part.",
      "type": "integer",
      "minimum": 0,
      "maximum": 4294967295
    },
    "pre": {
      "description": "Regular reports in the trace before RUN_START.",
      "type": "integer",
      "minimum": 0,
      "maximum": 225000
    },
    "markers": {
      "description": "16-byte markers in this part.",
      "type": "integer",
      "minimum": 0,
      "maximum": 4096
    },
    "irregular": {
      "description": "Irregular reports in this part.",
      "type": "integer",
      "minimum": 0,
      "maximum": 32
    },
    "markersDropped": {
      "description": "In the whole trace, like the two that follow.",
      "type": "integer",
      "minimum": 0,
      "maximum": 4294967295
    },
    "irregularDropped": {
      "type": "integer",
      "minimum": 0,
      "maximum": 4294967295
    },
    "badTimes": {
      "description": "Reports whose event time was not usable and was replaced by the handler time.",
      "type": "integer",
      "minimum": 0,
      "maximum": 4294967295
    },
    "end": {
      "description": "How the tail ended.",
      "enum": [
        "complete",
        "new-run",
        "disconnect",
        "hidden",
        "no-reports"
      ]
    },
    "capped": {
      "description": "Recording stopped at a size limit before the end of the run.",
      "type": "boolean"
    },
    "skipped": {
      "description": "Runs of this visit not recorded or dropped so far because of a limit.",
      "type": "integer",
      "minimum": 0,
      "maximum": 255
    },
    "event": {
      "description": "The v2 event of the run, or null.",
      "type": [
        "object",
        "null"
      ]
    },
    "notStarted": {
      "description": "Why a Guided start sent nothing.",
      "enum": [
        "moving",
        "no-data",
        "noisy",
        "already-centered",
        "quick-zone",
        "far-start",
        null
      ]
    },
    "preflight": {
      "description": "Why a Quick was blocked before any command, or null.",
      "type": [
        "object",
        "null"
      ],
      "additionalProperties": false,
      "required": [
        "stage",
        "reason",
        "side",
        "offset"
      ],
      "properties": {
        "stage": {
          "enum": [
            "settle",
            "baseline",
            "hold"
          ]
        },
        "reason": {
          "enum": [
            "no-input",
            "gaps",
            "moving",
            "off-center",
            "settled",
            "unknown"
          ]
        },
        "side": {
          "enum": [
            "left",
            "right",
            null
          ]
        },
        "offset": {
          "description": "Percent of full travel.",
          "type": [
            "number",
            "null"
          ],
          "minimum": 0,
          "maximum": 200
        }
      }
    }
  }
});
