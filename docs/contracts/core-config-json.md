# Core Config JSON (v1)

This is the exact secret-free object passed to §new AnySearchCore(configJson)§. It is produced by §src/config.ts:toCoreConfig§ and consumed by Rust §config.rs§.

All keys are camelCase. §baseURL§ keeps the uppercase URL spelling. Unknown keys are rejected (serde §deny_unknown_fields§). Missing optional fields take the documented defaults.

~~~json
{
  "endpoints": [
    {
      "id": "primary",
      "baseURL": "https://api.anysearch.com",
      "account": "anysearch-main",
      "dailyQuota": 1000,
      "priority": 0,
      "weight": 1,
      "requestsPerSecond": 10,
      "enabled": true
    }
  ],
  "pool": {
    "strategy": "round-robin",
    "maxAttempts": 3,
    "maxConcurrentPerEndpoint": 4,
    "maxConcurrent": 32,
    "requestTimeoutMs": 20000,
    "searchRequestTimeoutMs": 20000,
    "extractRequestTimeoutMs": 45000,
    "operationBudgetMs": 55000,
    "retryBaseDelayMs": 200,
    "retryMaxDelayMs": 2000,
    "respectRetryAfter": true
  },
  "recovery": {
    "mode": "on-demand",
    "intervalMs": 900000,
    "minProbeIntervalMs": 60000,
    "probeQuery": "anysearch quota probe",
    "probeMaxResults": 1,
    "maxProbesPerRound": 1,
    "maxProbeConcurrency": 3
  },
  "quota": {
    "defaultDailyLimit": 1000,
    "anonymousDailyLimit": 1000,
    "persist": true
  },
  "state": {
    "file": "C:/Users/<user>/.dsh/storages/anysearch-loop/quota-state.json",
    "flushIntervalMs": 1000
  },
  "http": {
    "proxyUrl": null,
    "noProxy": null,
    "extraCaFile": null,
    "connectTimeoutMs": 10000,
    "maxResponseBytes": 4194304,
    "maxExtractContentChars": 1000000
  }
}
~~~

Rules:

- §endpoints§ is non-empty; §id§ unique; §account§ defaults to §id§ in TS.
- §state.file§ is always an absolute path resolved by TS (from §$DSH_HOME§ when the plugin config uses null).
- §http.proxyUrl§, §noProxy§ and §extraCaFile§ are §string | null§.
- §baseURL§ must be absolute http(s), without userinfo/query/fragment.
- §recovery.maxProbeConcurrency§ (default §3§, §1..8§) bounds how many probes one explicit batch round (§endpointIds§) runs at once.
- Credentials are **not** in this object. Each N-API operation receives a separate §Record<endpointId, string>§ (missing entry = anonymous).
