# Publishing in Canva needs staff

Visitors may draft in Canva but never share, export or publish.

```hands-rule
{ "id": "canva-publish-staff", "then": "block",
  "when": { "app": {"in": ["mcp:canva", "web:https://www.canva.com"]},
            "effect": {"in": ["send", "publish"]}, "audience": {"eq": "public"} } }
```
