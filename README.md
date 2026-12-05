# cut-the-slop

An [OpenCode](https://opencode.ai) plugin that cuts a turn off as soon as its visible text exceeds a character limit, then makes the model rewrite it shorter.

## Install

```
opencode plugin add github:rnovatorov/cut-the-slop#v0.2.0
```

## Options

`plugin add` is OpenCode's installer. It registers the plugin in your global `opencode.jsonc`. To set options, write that entry as an object with `package` and `options`:

```jsonc
{
  "plugins": [
    {
      // a git tag: stays on that release until you change it
      "package": "github:rnovatorov/cut-the-slop#v0.2.0",
      // all three options are required
      "options": {
        // character limit per turn, unicode characters
        "chars": 1800,
        // retries before the plugin asks whether to continue
        "attempts": 3,
        // text sent to the model, with {count} and {limit} filled in
        "template": "Your reply was automatically classified as a wall of slop. Please use your intelligence to compress the answer and focus on the essential.",
      },
    },
  ],
}
```

## How it works

1. While a turn runs, the plugin counts all visible text the model writes, across every step. Thinking is not counted.
2. Over the limit, the turn is interrupted and the model is sent the `template` prompt.
3. Rewrites that finish on their own are checked the same way.
4. After `attempts` failed rewrites, a permission prompt asks whether to keep going.
5. A new message from you resets the retries. It also drops a pending permission prompt, so allowing it afterwards changes nothing.
6. Subagents are not limited. Agents read long output fine. The limit is for human eyes.

## License

MIT
