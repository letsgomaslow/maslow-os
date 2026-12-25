---
title: Discounts over 10% need a manager
---

Sales staff may give up to 10% off. Anything more needs a manager's tap.

```hands-rule
[
  { "id": "discount-over-10", "then": "confirm",
    "when": { "field": {"contains": "discount"}, "value": {"gt": 10} } },
  { "id": "discount-over-50", "then": "block", "note": "Never more than half off",
    "when": { "field": {"contains": "discount"}, "value": {"gt": 50} } }
]
```

```json
{ "this": "is an ordinary code block and is ignored" }
```
