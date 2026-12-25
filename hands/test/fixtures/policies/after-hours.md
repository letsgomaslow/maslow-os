# No outside sends after hours

```hands-rule
{ "id": "after-hours-send", "then": "confirm",
  "when": { "effect": {"eq": "send"} },
  "any": [ { "time": {"gte": "18:00"} }, { "time": {"lt": "08:00"} }, { "weekday": {"in": ["sat", "sun"]} } ] }
```
