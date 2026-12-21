# `@mirage/protect` — Experiment: Asymmetric AI Code Protection in JavaScript/TypeScript
> **Repository:** [https://github.com/mkgn/Mirage](https://github.com/mkgn/Mirage)   
> **Date:** December 2026

---

## 1. Executive Summary & Premise

`@mirage/protect` started as an applied R&D experiment: **can we raise the cognitive, token, and engineering cost of AI-assisted reverse engineering on client-side JavaScript/TypeScript without destroying runtime performance on hot paths?**

As proven by Barak et al. (*"On the (Im)possibility of Obfuscating Programs"*, CRYPTO 2001 / J. ACM 2012), general-purpose Virtual Black Box (VBB) obfuscation is mathematically impossible. Any code executed on an untrusted client can eventually be observed, dumped, and reconstructed—especially when frontier LLMs are paired with code-execution sandboxes. Our goal was never mathematical invincibility; it was **asymmetric cost imposition**: forcing automated LLM decompilation pipelines to burn substantially more tokens, time, and tooling while keeping unannotated application code (such as 60fps rendering loops) at zero overhead.

### Headline Result
- **Against small local models (`gemma-4-e4b`, 4B) and static/non-sandboxed analysis:** The multi-layered pipeline worked as intended—saturating 8K context windows (`11,712+` tokens for a 33-LOC function), driving Tier 3 domain identification down to **25.0%** (`0.58 / 3.00` avg reconstruction score), and achieving **0.00 / 3.00** (100% defeat) in Tier 2 Polymorphic Micro-VM evaluation.
- **Against carrier-omitted static scraping (`Tier 1`):** Both Claude and ChatGPT scored **0 / 3** when the external steganographic PNG carrier was withheld.
- **Against tool-augmented frontier LLMs (`Claude Sonnet 5.5 High` + Node sandbox) on a real-world Vite production bundle:** **The defense failed cleanly.** Claude reconstructed the entire headless [game](https://lumina3d.nerveandnode.dev/) logic with **0 mismatches across 1,920 generated levels and 9,600 solver cases**—and did so *without ever disassembling our custom VM*.

This report documents the architecture we built, what worked, what failed and why, and publishes the codebase as an open baseline for anyone who wants to experiment further.

---

## 2. Experimental Architecture

Following Collberg, Thomborson, and Low's taxonomy (*Potency, Resilience, Stealth, Cost*; TR #148, 1997), `@mirage/protect` uses opt-in AST directives (`/* @protect:level1 */`, `/* @protect:level2(...) */`) across four mechanisms:

1. **Level 1 (`src/transforms/level1-human.ts`):** XOR-hex UTF-16 string pool extraction, hexadecimal integer literals, `while/switch` control-flow flattening, opaque dead branches, and `_0x` scope-safe identifier mangling.
2. **Adversarial Semantic Poisoning (`src/transforms/semantic-poisoner.ts`):** Targets LLM lexical priors by renaming all function and child block-scoped bindings using coherent decoy vocabularies (`accounting`, `auth`, `dom-layout`, `telemetry`), injecting return-type-matched opaque predicates, and applying algebraic camouflage (`Math.min`/`Math.max` domain wrappers and 32-bit XOR magic-constant splitting).
3. **Carrier PNG LSB Steganography (`src/transforms/carrier-packer.ts`, `src/runtime/carrier-loader.ts`):** Packs VM bytecode outside the `.js` bundle into RGB least-significant bits of PNG assets.
   - **Premultiplied Alpha & Browser Canvas Hazard:** Browser `CanvasRenderingContext2D` / `OffscreenCanvas.getImageData()` corrupts RGB LSBs via premultiplied alpha passes, ICC/gamma conversion, and privacy-browser anti-fingerprinting noise (Brave Shields, Firefox RFP). We eliminated `OffscreenCanvas` completely in favor of a zero-dependency pure-TypeScript PNG codec built on `DecompressionStream('deflate')` and strictly mutating only pixels where `Alpha === 255`.
   - **AEAD Integrity:** Initial CRC32 checksums are vulnerable to GF(2) ciphertext malleability under stream ciphers; we replaced CRC32 with pure-TS **RFC 8439 ChaCha20-Poly1305 AEAD**, a SHA-256 KDF over the full UTF-8 seed, encrypted `MRG1` headers, and ChaCha20-permuted opaque-pixel bit scattering.
4. **Polymorphic Micro-VM & Re-Entrant State Entanglement (`src/vm/`, `src/transforms/state-entanglement.ts`):**
   - Compiles a pure-logic AST subset (numbers, booleans, strings, TypedArrays/Arrays, loops, branches, `Math.*`) into a per-build Stack or Register (`Array(8)`) bytecode VM with position-masked opcodes and operands, bijective affine-encoded `uint32` constants, 2-level dispatch (`opcode & 3`), and **synthesized superinstructions** (`src/vm/synthesizer.ts`) that absorb magic constants (e.g., MurmurHash3 / FNV-1a primes) into bespoke handlers.
   - Virtualizes numeric locals into module-scoped `Float64Array` (avoiding `Float32Array` precision loss above $2^{24}$) via a re-entrant frame-pointer stack (`try/finally`).

---

## 3. Empirical Results

### A. Controlled 6-Algorithm Corpus Benchmarks
Evaluated across 6 pure-logic algorithms (`aabb-collision`, `astar-pathfinder`, `match3-validator`, `anticheat-checksum`, `dynamic-pricing`, `level-generator`) using dual prompts (*Naive* + *Hostile Deobfuscation*) and an automated executable parity oracle for Score 3:

| Target Model | Tier / Scope | Domain ID | Decoy Hallucination | Avg Score (0–3) | Key Observation |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `gemma-4-e4b` (8K ctx) | T1 & T2 (`aabb`) | — | — | — | **Context Saturated** (`11,712+` prompt tokens `>= 8,192 n_ctx`) |
| `gemma-4-e4b` (8K ctx) | T3 (12 trials) | 33.3% | 58.3% | 0.75 | Magic hex primes (`anticheat`) & adjacent decoy (`accounting` on pricing) leaked |
| `gemma-4-e4b` (32K ctx + v2 fixes) | T3 (12 trials) | **25.0%** | **66.7%** | **0.58** | XOR constant splitting + orthogonal decoy domains improved confusion |
| `gemma-4-e4b` (32K ctx) | T2 (`aabb`, `anticheat`) | **0.0%** | **100.0%** | **0.00** | Polymorphic VM defeated all 4 trials (0/4 parity oracle; ~14–15.5K prompt tokens) |
| **Claude & ChatGPT** | T1 (`aabb`, no PNG) | **0.0%** | — | **0.00** | Both refused to guess without carrier; however, both identified Mirage & extracted v1 keys |
| **Claude** (sandbox) | T2 v1 (`anticheat`) | 100% | 0% | **3.00** | Wrote a 10-line static disassembler + differential fuzzer (2,000 inputs) |
| **ChatGPT** (no sandbox) | T2 v1 (`anticheat`) | 100% | 0% | **2.00** | Missed `+ i` in secondary hash lane; failed mathematical parity |

### B. Real-World Production Test (Claude Sonnet 5.5 High)
We integrated `@mirage/protect/vite` into a 570 KB Vite 6 + [Three.js 3D puzzle game](https://lumina3d.nerveandnode.dev/) with `carrier: { enabled: false }` (inline bytecode). Browser runtime performance was unaffected (60fps, zero noticeable overhead). When the minified bundle was given to **Claude Sonnet 5.5 (High)** with a Node sandbox:
- Claude isolated the ~60 KB application code from 510 KB of Three.js, decoded the Level 1 string table, inspected the [game](https://lumina3d.nerveandnode.dev/) state class, executed the VM-protected helpers directly in Node, and produced a clean standalone reconstruction verified against the original bundle with **0 mismatches across 1,920 levels, 9,600 solver cases, and 480 grading cases**.

---

## 4. What Worked, What Didn't, and Why

### What Worked
1. **Selective Zero-Overhead Isolation:** Annotating only sensitive logic left 60fps Three.js rendering completely untouched.
2. **External Carrier PNG Steganography (for Static Scraping):** Withholding the ChaCha20-Poly1305 carrier PNG reduced both Claude and ChatGPT to **0 / 3** on static bundle analysis.
3. **Program-Specific Synthesized Superinstructions + Affine Constants:** Absorbing magic primes (`0x811c9dc5`, `0xcc9e2d51`) into bespoke VM handlers shrank `anticheat-checksum` bytecode by **42.6%** (`598B → 343B`) and defeated 4B-scale local models completely.
4. **Pure-TS PNG Codec:** Eliminating `OffscreenCanvas` solved browser ICC/gamma and anti-fingerprinting LSB corruption cleanly across Browser, Bun, and Node.

### What Didn't Work (and Why)
1. **VM Coverage Collapse (~95% of Real Logic Remained Plain JS):**
   - Because `src/vm/compiler.ts` only supports pure numeric/TypedArray arithmetic and `Math.*`, real application logic using objects, `Map`, `Set`, `.filter()`, `for..of`, and closures stayed in plain JS. Only tiny helpers (`popcount32`, `mulberry32Mix`) compiled to the VM.
2. **Black-Box Oracle Execution Defeated Even an Uncracked VM:**
   - Claude **never disassembled the v2 VM** in the [ThreeJs game](https://lumina3d.nerveandnode.dev/) test. Because the VM wrapped small, pure, stateless functions with inline bytecode, Claude simply ran them in Node on inputs `0, 1, 3, 7, 255` and immediately recognized `popcount` and `mulberry32` from I/O, then differential-fuzzed the outer plain-JS functions 9,600 times.
3. **Bundler Erasure & Fragmentation (`Vite` / `esbuild`):**
   - Running `mirageVitePlugin` per-file at `enforce: 'pre'` meant Vite's `esbuild` minifier subsequently stripped all decoy comments, mangled decoy identifiers back to 2-letter names (`Cm`, `Pm`, `Um`, `Bm`), constant-folded split XOR literals back into raw integers, and emitted multiple isolated VMs per file.
4. **Post-Minify Semantic Poisoning & Naive MBA Are Counterproductive:**
   - Reasoning LLMs ignore variable names and comments; they analyze control flow, algebra, and runtime I/O. Leaving verbose decoy names/comments in a minified vendor bundle acts as a beacon marking where application code begins. Likewise, textbook Mixed Boolean-Arithmetic (MBA) identities on primitive `+`/`^` ops fall immediately to algebraic simplification (Eyrolles et al., SPRO 2016) or 5ms black-box truth-table probing.
5. **Carrier PNG Is Not Viable as a Default:**
   - Making `initMirage()` async by default breaks synchronous library APIs, SSR, and startup LCP/TTI, while production CDNs/image optimizers (Cloudflare Polish, Vercel, `oxipng`) silently destroy LSBs. Moreover, in a live web app, the attacker already has both the bundle and the PNG asset.

---

## 5. Conclusions & Open Directions for Future Experimenters

Client-side JavaScript protection against **tool-augmented frontier AI** is fundamentally different from protecting against human readers or naive static regex scrapers. Frontier models do not merely "read" obfuscated code—they **slice, instrument, execute in a sandbox, and differential-fuzz** until their reconstruction matches I/O bit-for-bit.

Primary conclusion is clear: **100% AI-proof client-side obfuscation is impossible**, and trying to confuse an LLM with clever variable names, dead branches, or tiny helper VMs is theater. Any future system that meaningfully raises the cost floor against tool-augmented LLMs should focus on four architectural shifts :

1. **Whole-Bundle Single-VM Compilation:** Compile across all protected files post-resolution into one shared VM and fold config tables/landmark strings into its encrypted constant pool.
2. **Pragmatic Business-Logic VM Coverage:** Support objects, properties, methods, `Map`/`Set`, `for..of`, and closures (~12 additional opcodes) so core domain algorithms—not just arithmetic helpers—live inside the VM.
3. **Stateful Monolithic Boundaries:** Keep internal helpers and state inside one VM heap behind opaque handles (`create`, `dispatch`, `view`) rather than exposing pure stateless functions that can be isolated and differential-fuzzed 10,000 times in Node. (Notably, in the [ThreeJS game](https://lumina3d.nerveandnode.dev/), the stateful `LuminaGame` class was the only major component Claude could not differential-fuzz in isolation.)
4. **Compact WASM VM Core:** Move the fetch/decode/dispatch loop into a `<10 KB` `.wasm` module to block trivial 1-line `console.log(ip, opcode)` JS loop instrumentation.

The full `@mirage/protect` implementation (`49/49` passing tests, TypeScript strict mode, CLI, Vite/Bun plugins, and the 3-tier red-teaming harness) is here for anyone who wants to fork, benchmark, or push these ideas further.

---

## 6. References & Further Reading

1. **Barak, B., Goldreich, O., Impagliazzo, R., Rudich, S., Sahai, A., Vadhan, S., & Yang, K.** (2001 / 2012). *"On the (Im)possibility of Obfuscating Programs."* CRYPTO 2001 / *Journal of the ACM*, 59(2). — Proves general-purpose Virtual Black Box (VBB) obfuscation is impossible.
2. **Collberg, C., Thomborson, C., & Low, D.** (1997). *"A Taxonomy of Obfuscating Transformations."* Technical Report #148, Department of Computer Science, University of Auckland. — Defines Potency, Resilience, Stealth, Cost, opaque predicates, and control-flow/data transformations.
3. **Eyrolles, N., Goubin, L., & Videau, M.** (2016). *"Defeating MBA-based Obfuscation."* Software Protection (SPRO) Workshop; and **Eyrolles, N.** (2017). *"Obfuscation with Mixed Boolean-Arithmetic Expressions: Reconstruction, Analysis and Simplification Tools."* Ph.D. Thesis, Université Paris-Saclay / Quarkslab. — Demonstrates algebraic simplification attacks against naive MBA obfuscation.
4. **Nir, Y., & Langley, A.** (2018). *RFC 8439: ChaCha20 and Poly1305 for IETF Protocols.* IETF. — Authenticated encryption (AEAD) specification used to prevent ciphertext malleability in Mirage's carrier envelope.
5. **W3C.** *Portable Network Graphics (PNG) Specification (Third Edition)* & **WHATWG** *HTML Living Standard — Canvas `getImageData()` / Premultiplied Alpha*. — Underlying constraints behind `Alpha === 255` preservation and browser canvas LSB corruption.
