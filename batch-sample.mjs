// Fixed public fixtures. Raw Rust batch stdout.
export const batchSample = {
  "burst": {
    "elapsedMs": 5375.514,
    "foregroundAtMs": 702.50697,
    "guardMs": 85.15235999999993,
    "historyMs": [
      745.08315,
      617.3546100000001,
      702.50697,
      787.6593300000002,
      659.9307900000001
    ],
    "jobs": [
      {
        "answer": {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 443.9755
        },
        "atMs": 0.0019,
        "completedMs": 444.2084,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 879.6169,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 879.615
            },
            {
              "blocker": null,
              "finishMs": 425.76370000000003,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 425.76180000000005
            }
          ],
          "selected": 1
        },
        "elapsedMs": 444.1739,
        "id": 0,
        "jobId": 0,
        "queueMs": 0.1821
      },
      {
        "answer": {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 805.016
        },
        "atMs": 0.1298,
        "completedMs": 805.2226999999999,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 879.7448,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 879.615
            },
            {
              "blocker": "DRAIN",
              "finishMs": 851.5255000000001,
              "pending": 1,
              "queueMs": 425.63390000000004,
              "serviceMs": 425.76180000000005
            }
          ],
          "selected": 0
        },
        "elapsedMs": 805.0673,
        "id": 1,
        "jobId": 0,
        "queueMs": 0.0207
      },
      {
        "answer": {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
          "tokens": 30,
          "wallMs": 1097.0092
        },
        "atMs": 0.1555,
        "completedMs": 1902.3888,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 2396.5934,
              "pending": 1,
              "queueMs": 879.5893000000001,
              "serviceMs": 1516.8486
            },
            {
              "blocker": "DRAIN",
              "finishMs": 1165.1046999999999,
              "pending": 1,
              "queueMs": 425.6082,
              "serviceMs": 739.3409999999999
            }
          ],
          "selected": 0
        },
        "elapsedMs": 1902.0774999999999,
        "id": 2,
        "jobId": 1,
        "queueMs": 805.0554
      },
      {
        "answer": {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 694.6537999999999
        },
        "atMs": 444.2608,
        "completedMs": 2596.9231,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 3276.2084000000004,
              "pending": 2,
              "queueMs": 1952.3326000000002,
              "serviceMs": 879.615
            },
            {
              "blocker": "DRAIN",
              "finishMs": 870.0226,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 425.76180000000005
            }
          ],
          "selected": 0
        },
        "elapsedMs": 2152.6443999999997,
        "id": 3,
        "jobId": 0,
        "queueMs": 1457.9812
      },
      {
        "answer": {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20",
          "tokens": 70,
          "wallMs": 2098.14
        },
        "atMs": 702.8293,
        "completedMs": 4695.1125,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 6067.5242,
              "pending": 3,
              "queueMs": 2573.3791000000006,
              "serviceMs": 2791.3158
            },
            {
              "blocker": "FOREGROUND",
              "finishMs": 2069.3287,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 1366.4994
            }
          ],
          "selected": 0
        },
        "elapsedMs": 3992.2524,
        "id": 4,
        "jobId": 2,
        "queueMs": 1894.0801999999999
      },
      {
        "answer": {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 680.3606
        },
        "atMs": 702.8908,
        "completedMs": 5375.4989000000005,
        "decision": {
          "routes": [
            {
              "blocker": null,
              "finishMs": 6947.1392,
              "pending": 4,
              "queueMs": 5364.6334,
              "serviceMs": 879.615
            },
            {
              "blocker": "FOREGROUND",
              "finishMs": 1128.6526000000001,
              "pending": 0,
              "queueMs": 0.0,
              "serviceMs": 425.76180000000005
            }
          ],
          "selected": 0
        },
        "elapsedMs": 4672.5770999999995,
        "id": 5,
        "jobId": 0,
        "queueMs": 3992.2076
      }
    ]
  },
  "comparison": {
    "breakEvenRequests": 2,
    "comparable": 6,
    "excluded": 0,
    "extraSetupMs": 940.3607999999999,
    "meanRegretMs": 0.0,
    "meanSavingsMs": 754.8702666666668,
    "minRegretMs": 0.0,
    "pairs": [
      {
        "actualMs": [
          807.8705,
          376.00149999999996
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 0,
        "predictedMs": [
          879.615,
          425.76180000000005
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          14,
          14
        ]
      },
      {
        "actualMs": [
          1250.2688,
          588.6898
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 1,
        "predictedMs": [
          1516.8486,
          739.3409999999999
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          30,
          30
        ]
      },
      {
        "actualMs": [
          2149.6799,
          1055.8066
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 2,
        "predictedMs": [
          2791.3158,
          1366.4994
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          70,
          70
        ]
      },
      {
        "actualMs": [
          782.0551,
          337.0984
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 3,
        "predictedMs": [
          879.615,
          425.76180000000005
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          14,
          14
        ]
      },
      {
        "actualMs": [
          1282.9861,
          506.67879999999997
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 4,
        "predictedMs": [
          1516.8486,
          739.3409999999999
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          30,
          30
        ]
      },
      {
        "actualMs": [
          2107.0568,
          986.4205000000001
        ],
        "actualWinner": "B",
        "comparable": true,
        "id": 5,
        "predictedMs": [
          2791.3158,
          1366.4994
        ],
        "predictedWinner": "B",
        "regretMs": 0.0,
        "sameText": true,
        "tokens": [
          70,
          70
        ]
      }
    ],
    "totalRegretMs": 0.0,
    "wrong": 0,
    "wrongRate": 0.0
  },
  "mode": "cpu-loopback",
  "modelSha256": "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
  "profiles": [
    {
      "calibrationMs": 667.1169,
      "calibrationTokens": 16,
      "decodeMs": 398.271,
      "healthMs": [
        0.1673,
        0.1053,
        0.0591,
        0.10830000000000001,
        0.0816,
        0.0669,
        0.0804,
        0.0605
      ],
      "jitterMs": 0.0869,
      "loadMs": 721.1447,
      "threads": 2
    },
    {
      "calibrationMs": 321.103,
      "calibrationTokens": 16,
      "decodeMs": 195.987,
      "healthMs": [
        0.1967,
        0.0634,
        0.0678,
        0.0994,
        0.06430000000000001,
        0.0679,
        0.0605,
        0.0577
      ],
      "jitterMs": 0.13240000000000002,
      "loadMs": 619.2578,
      "threads": 6
    }
  ],
  "released": true,
  "schema": "compute-lab.batch.v1",
  "totalMs": 20338.0023,
  "trials": [
    {
      "answers": [
        {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 807.8705
        },
        {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 376.00149999999996
        }
      ],
      "id": 0,
      "jobId": 0,
      "order": [
        0,
        1
      ]
    },
    {
      "answers": [
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
          "tokens": 30,
          "wallMs": 1250.2688
        },
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
          "tokens": 30,
          "wallMs": 588.6898
        }
      ],
      "id": 1,
      "jobId": 1,
      "order": [
        1,
        0
      ]
    },
    {
      "answers": [
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20",
          "tokens": 70,
          "wallMs": 2149.6799
        },
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20",
          "tokens": 70,
          "wallMs": 1055.8066
        }
      ],
      "id": 2,
      "jobId": 2,
      "order": [
        0,
        1
      ]
    },
    {
      "answers": [
        {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 782.0551
        },
        {
          "finish": "stop",
          "text": "小安需要在週五前提交網路測試報告。",
          "tokens": 14,
          "wallMs": 337.0984
        }
      ],
      "id": 3,
      "jobId": 0,
      "order": [
        1,
        0
      ]
    },
    {
      "answers": [
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
          "tokens": 30,
          "wallMs": 1282.9861
        },
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10",
          "tokens": 30,
          "wallMs": 506.67879999999997
        }
      ],
      "id": 4,
      "jobId": 1,
      "order": [
        0,
        1
      ]
    },
    {
      "answers": [
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20",
          "tokens": 70,
          "wallMs": 2107.0568
        },
        {
          "finish": "stop",
          "text": "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20",
          "tokens": 70,
          "wallMs": 986.4205000000001
        }
      ],
      "id": 5,
      "jobId": 2,
      "order": [
        1,
        0
      ]
    }
  ],
  "workloads": [
    {
      "budget": 24,
      "id": 0,
      "kind": "short",
      "prompt": "請用一行繁體中文簡短回答：誰必須在什麼時間前提交什麼報告？會議紀錄：週三討論測試進度，小安需要在週五前提交網路測試報告。"
    },
    {
      "budget": 48,
      "id": 1,
      "kind": "medium",
      "prompt": "請依序列出從 1 到 10 的整數，每個數字以一個英文逗號加空格分隔。只輸出這些數字和分隔符號。"
    },
    {
      "budget": 96,
      "id": 2,
      "kind": "long",
      "prompt": "列出從 1 到 20 的整數，用英文逗號加空格分隔。只輸出這些數字和分隔符號，不要解釋。"
    }
  ]
};
