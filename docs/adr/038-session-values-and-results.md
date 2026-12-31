# ADR 038: values and results of browser sessions

Status: accepted (requested by the maintainer, as an exception to the feature freeze of the MVP); SDK 0.5.0.
Extends [ADR 034](034-interactive-browser-sessions.md) and [ADR 036](036-session-hops-navigation-and-subresources.md).

## Context

A `navigate` step could only use a top-level key of the last JSON document, with at most 400 characters. Sources also
nest their values, publish signed URLs that are longer, or put them into an attribute. A session that ends at a JSON or
text document returned the markup with which the browser shows it.

## Decision

- **Paths.** `fromJson` also takes `{ path: [...] }` with 1 to 8 keys of objects (strings) and positions in arrays
  (numbers). Only own properties are followed, and a key never fits an array, nor a position an object. A string stays
  one literal key, dots included, so existing plugins mean what they meant. `__proto__`, `constructor` and `prototype`
  are refused in both forms. They never worked, because documents that contain them are refused as well.
- **Two limits.** A value for a query keeps its 400 characters. A URL to go to may have 8192 once encoded, the limit of
  every other target. With the headers it fits into the 16 KiB that Node.js accepts as the head of a request, in the
  egress proxy and elsewhere. Every URL passes the same checks as before: HTTPS, port 443, no credentials, a declared
  host, the destination of the step, and all of that again for each redirect.
- **`fromSelector`** reads `href`, `content` or `data-*` of the only element that matches one CSS selector, with a fixed
  function of the server. It waits for the element as a click does, and only in the document where the last step ended.
  A relative URL refers to the base of its document, and then passes the same checks.
- **`result`** returns the body of the final document as `content`: JSON within the bounds of other session documents,
  or text. The media type has to match, the body must be UTF-8 and has at most 1 MiB, or less if the request says so.
  Refusals and challenges are judged first. `html` is empty then. Without `result` nothing changes.

## Alternatives

- **Dots in a string as a path.** Changes what existing keys mean, and cannot express a key with a dot.
- **JSONPath or JMESPath.** A dependency and a language, with filters and wildcards that no request needs.
- **A function of the provider that runs in the page.** Arbitrary code in the browser, refused by ADR 034.
- **A separate method for data.** One more operation for each layer, for the same session.
- **One limit of 8192.** Queries would grow without a need, and several of them exceed the target anyway.

## Consequences

The SDK and the toolkit move to 0.5.0, and plugins need a range that includes it. The toolkit reads results with the
function of the SDK that the server uses. A plugin that needs none of this can claim several lines, see
[ADR 008](008-compatibility.md).
