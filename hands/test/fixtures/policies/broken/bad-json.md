# Refunds need staff

```hands-rule
{ "id": "refunds", "then": "block", "when": { "label": {"contains": "refund"} }
```

```hands-rule
{ "id": "fine-rule", "then": "confirm", "when": { "kind": {"eq": "press"} } }
```
