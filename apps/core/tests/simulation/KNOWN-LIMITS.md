# Known limits

Real faults that the simulator can find and that the user has accepted. Add one only after the user accepts it. Remove it
when it is fixed.

## A web cache that is ahead of the server keeps a client behind for good

- **Conditions:** the Core database was restored from an older backup.
- **Reason:** nothing else leads to it.

## A damaged wake holds back the heartbeat for up to about 32 minutes

- **Check:** `core/recovery`, "no second heartbeat has run since the last fault".
- **Conditions:** Core ends after it stores the request of a heartbeat wake and before it marks the wake as delivered in
  `schedules.db`, and the stored request is damaged too. Each delivery of that wake then fails until the retries are used
  up. A restart begins the retries again.
- **Reason:** it needs both faults for the same wake, and the heartbeat goes on by itself. To drop a wake that cannot
  start would make a short Redis outage skip a heartbeat.
