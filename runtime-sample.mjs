// Unedited output of the default Rust CPU run. See RUST.md for reproduction.
export const recorded = {
  "backend": "cpu",
  "budget": 64,
  "completion": {
    "decodeMs": 199.91,
    "finish": "stop",
    "promptMs": 238.02,
    "text": "小安需要在週五前提交網路測試報告。",
    "tokens": 14,
    "wallMs": 440.34159999999997
  },
  "hosts": 1,
  "mode": "llama.cpp-loopback",
  "modelSha256": "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
  "prompt": "請用一行繁體中文簡短回答：誰必須在什麼時間前提交什麼報告？會議紀錄：週三討論測試進度，小安需要在週五前提交網路測試報告。",
  "released": true,
  "schema": "compute-lab.rust.cpu.v1",
  "selected": "B",
  "totalMs": 4489.4907,
  "workers": [
    {
      "calibrationMs": 867.8221000000001,
      "calibrationTokens": 16,
      "decodeMs": 500.342,
      "estimatedMs": 2469.2136,
      "healthMs": [
        0.1899,
        0.1999,
        0.17049999999999998,
        0.0858,
        0.46759999999999996,
        0.17479999999999998,
        0.1304,
        0.1582
      ],
      "id": "A",
      "jitterMs": 0.2971,
      "loadMs": 1026.4234000000001,
      "misses": 0,
      "p95Ms": 0.46759999999999996,
      "threads": 2
    },
    {
      "calibrationMs": 401.4043,
      "calibrationTokens": 16,
      "decodeMs": 233.554,
      "estimatedMs": 1148.8415,
      "healthMs": [
        0.2281,
        0.1708,
        0.09670000000000001,
        0.1113,
        0.2217,
        0.16369999999999998,
        0.1537,
        0.1674
      ],
      "id": "B",
      "jitterMs": 0.06440000000000001,
      "loadMs": 931.3091,
      "misses": 0,
      "p95Ms": 0.2281,
      "threads": 6
    }
  ]
};
