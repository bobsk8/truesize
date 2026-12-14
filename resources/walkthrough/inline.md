# One number per import

| You see | It means |
|:--|:--|
| `✓ 23 kB` | In your build, and it weighs this much there |
| `+66 kB` | Importing it adds this much to your build |
| `~+66 kB` | It adds at least this much: your build already has part of it |
| `66 kB` | No build to compare with yet: a local estimate |
| `0 B · type` | Type-only import, erased at compile time |

Hover an import for all three sizes (min, gzip, brotli) and where each number comes from.

Everything is measured on your machine. Nothing is sent anywhere.
