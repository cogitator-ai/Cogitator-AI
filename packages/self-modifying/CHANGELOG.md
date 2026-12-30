# @cogitator-ai/self-modifying

## 19.4.81

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.88.1

## 19.4.80

### Patch Changes

- Updated dependencies [[`d063cdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/d063cdd2a90405fa0c31b1477f624fa6973fc0a5), [`a5bb540`](https://github.com/cogitator-ai/Cogitator-AI/commit/a5bb5401bc4143fe485df00117123b37f7cbf0c1), [`713b882`](https://github.com/cogitator-ai/Cogitator-AI/commit/713b882735b04e417f511559bb979c9952033c95)]:
  - @cogitator-ai/core@0.88.0
  - @cogitator-ai/types@0.96.0

## 19.4.79

### Patch Changes

- Updated dependencies [[`14b6c9f`](https://github.com/cogitator-ai/Cogitator-AI/commit/14b6c9fbf7ea8d7a46fb5eacaf8237d12a0c5197), [`cc12e4e`](https://github.com/cogitator-ai/Cogitator-AI/commit/cc12e4e8c4e4dc69257a5d7f78ed398adecd1ebd), [`1b53224`](https://github.com/cogitator-ai/Cogitator-AI/commit/1b53224f8650a595d8a9bc031a20d464aa19b1b7), [`0c91655`](https://github.com/cogitator-ai/Cogitator-AI/commit/0c91655f7d379dfc44ddd602e3f7d192afbbd251), [`58b68eb`](https://github.com/cogitator-ai/Cogitator-AI/commit/58b68eb806516a158e24c7a9d4b71205429379cb)]:
  - @cogitator-ai/core@0.87.0
  - @cogitator-ai/types@0.95.0

## 19.4.78

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.86.9

## 19.4.77

### Patch Changes

- Updated dependencies [[`72eba70`](https://github.com/cogitator-ai/Cogitator-AI/commit/72eba7023be69a855dfce4e0efd36f29895f65df), [`64ad953`](https://github.com/cogitator-ai/Cogitator-AI/commit/64ad9530ada39c678c3bfa52f3d1287492ffe376), [`b288fd4`](https://github.com/cogitator-ai/Cogitator-AI/commit/b288fd4fa1273fc6849a807fc0448f9259313577)]:
  - @cogitator-ai/core@0.86.8
  - @cogitator-ai/types@0.94.3

## 19.4.76

### Patch Changes

- Updated dependencies [[`35c4ecc`](https://github.com/cogitator-ai/Cogitator-AI/commit/35c4ecc4cb878003e2de9378f49efcf95dd29567), [`db4b51b`](https://github.com/cogitator-ai/Cogitator-AI/commit/db4b51b2562fb318d4e95420c6ff8498ff6ae53b), [`c0b5c38`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0b5c38507860b7ffb3472f1765d5aabbd622a5c), [`1d4b819`](https://github.com/cogitator-ai/Cogitator-AI/commit/1d4b81956f1bdab96dffa6b7aee908730f14c6d3)]:
  - @cogitator-ai/core@0.86.7
  - @cogitator-ai/types@0.94.2

## 19.4.75

### Patch Changes

- Updated dependencies [[`ccde838`](https://github.com/cogitator-ai/Cogitator-AI/commit/ccde838088861599aa4a0bd2989df499dc71a6fe)]:
  - @cogitator-ai/core@0.86.6
  - @cogitator-ai/types@0.94.1

## 19.4.74

### Patch Changes

- Updated dependencies [[`6cdcbc3`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdcbc3e993f5327e56ba9a1a05871828e835bda), [`bb7f7e3`](https://github.com/cogitator-ai/Cogitator-AI/commit/bb7f7e30b259d33ef184c6207ba69f66254aa963)]:
  - @cogitator-ai/core@0.86.5

## 19.4.73

### Patch Changes

- Updated dependencies [[`30680fc`](https://github.com/cogitator-ai/Cogitator-AI/commit/30680fcb16ffdda29ec5b661a69510d5979280e6)]:
  - @cogitator-ai/core@0.86.4

## 19.4.72

### Patch Changes

- [#444](https://github.com/cogitator-ai/Cogitator-AI/pull/444) [`775574f`](https://github.com/cogitator-ai/Cogitator-AI/commit/775574fc6e3ebd7f8711a2d45d3ca4baaa07dbcf) - Security: a generated tool could leave the sandbox. `import/**/('x')` passed the check of the code, and the error it fails with belongs to the host and led to its `process`. Any `import` is refused now, and the worker holds no host constructor that could build code.

  More fixes:

  - A required review that fails, cannot be read, or says `"Reject"` or `"false"` no longer lets the tool pass
  - `maxMemory` counts typed arrays, and holds when the process runs with `--max-old-space-size`, for example through `NODE_OPTIONS`. V8 puts that flag above the limit of a worker, so a tool could take gigabytes
  - Limits of `0` in resource constraints are limits, and `maxToolsActive` is checked against the generated tools in use
  - Safety rules for `config_change` see the values that change, such as `temperature <= 1`
  - A rollback restores the reflection depth and the tool strategy, takes back the tools made since the checkpoint also after the run, and picks the newest of checkpoints made in one millisecond
  - Checkpoints keep the whole agent config and tools that are instances of a class
  - A mode switch that did not help gives the agent its own temperature back
  - `generateTool()` asked twice for the same tool does not activate it twice
  - JSON after a bracket in the prose of an answer is found, and a brace inside a string no longer cuts a generated function short

- Updated dependencies [[`20e8a6d`](https://github.com/cogitator-ai/Cogitator-AI/commit/20e8a6d4900cf9f304b418d9e7f1adc94e9dc8f0)]:
  - @cogitator-ai/types@0.94.0
  - @cogitator-ai/core@0.86.3

## 19.4.71

### Patch Changes

- Updated dependencies [[`c7974bf`](https://github.com/cogitator-ai/Cogitator-AI/commit/c7974bf3ded0f25b29ba0e14ccdc0140e079d65f), [`f59d679`](https://github.com/cogitator-ai/Cogitator-AI/commit/f59d6793eae31acf9b8368e56a7320c1e77b0d59), [`911b7ae`](https://github.com/cogitator-ai/Cogitator-AI/commit/911b7aeb2f8aebbf770b8e0b8b756a1aee92aa76)]:
  - @cogitator-ai/types@0.93.1
  - @cogitator-ai/core@0.86.2

## 19.4.70

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.86.1

## 19.4.69

### Patch Changes

- [#439](https://github.com/cogitator-ai/Cogitator-AI/pull/439) [`8ab4bfc`](https://github.com/cogitator-ai/Cogitator-AI/commit/8ab4bfcc7b344e18505d596bc03f9d2db50ee0aa) - Graph query strings read lists in parentheses: `FILTER(?p.name in ("Alice", "Bob"))` used to keep only the first value and match nothing. A single value after `in` or `notIn` counts as a list of one. The header of `formatProofTree` is a straight box again. The README of `self-modifying` shows the `payload` the default constraints check, without it `ModificationValidator` rejects every tool request.

## 19.4.68

### Patch Changes

- Updated dependencies [[`c0ceee6`](https://github.com/cogitator-ai/Cogitator-AI/commit/c0ceee65bacb508fc45558c724ffd6f2664325fe)]:
  - @cogitator-ai/types@0.93.0
  - @cogitator-ai/core@0.86.0

## 19.4.67

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.85.1

## 19.4.66

### Patch Changes

- Updated dependencies [[`4de8de4`](https://github.com/cogitator-ai/Cogitator-AI/commit/4de8de42e4c5577db2d4b24827554331ef465c63)]:
  - @cogitator-ai/types@0.92.0
  - @cogitator-ai/core@0.85.0

## 19.4.65

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.84.1

## 19.4.64

### Patch Changes

- Updated dependencies [[`b84c910`](https://github.com/cogitator-ai/Cogitator-AI/commit/b84c91062dfb86422017593a3df5b33b191c3283), [`791cfdd`](https://github.com/cogitator-ai/Cogitator-AI/commit/791cfdd136a9a27a3e5ee9fe0db5d69a455708b0)]:
  - @cogitator-ai/core@0.84.0

## 19.4.63

### Patch Changes

- Updated dependencies [[`2bda9f0`](https://github.com/cogitator-ai/Cogitator-AI/commit/2bda9f021cdb3fda1b26c54b0d3fc66676ee7aa3)]:
  - @cogitator-ai/core@0.83.0

## 19.4.62

### Patch Changes

- Updated dependencies [[`881b9ac`](https://github.com/cogitator-ai/Cogitator-AI/commit/881b9ac4582e4d61107196a2d29ff79ebed18ba6), [`247d259`](https://github.com/cogitator-ai/Cogitator-AI/commit/247d2594452a8f5e9f0e8107f151f16f944fff73)]:
  - @cogitator-ai/core@0.82.0
  - @cogitator-ai/types@0.91.0

## 19.4.61

### Patch Changes

- Updated dependencies [[`1719f1e`](https://github.com/cogitator-ai/Cogitator-AI/commit/1719f1ec188aec02b29c13f03dd443a056de7b20), [`4bc0c4f`](https://github.com/cogitator-ai/Cogitator-AI/commit/4bc0c4f8281c0f379d0e46cac2edf3090f2b4ef2)]:
  - @cogitator-ai/core@0.81.0

## 19.4.60

### Patch Changes

- Updated dependencies [[`e9ed1a8`](https://github.com/cogitator-ai/Cogitator-AI/commit/e9ed1a83adfdf0ee500ccea03769635e73cf6810)]:
  - @cogitator-ai/types@0.90.0
  - @cogitator-ai/core@0.80.0

## 19.4.59

### Patch Changes

- Updated dependencies [[`b47d9a1`](https://github.com/cogitator-ai/Cogitator-AI/commit/b47d9a140deaceb28de7ca89f37dca87fd681db6)]:
  - @cogitator-ai/core@0.79.2

## 19.4.58

### Patch Changes

- Updated dependencies [[`2535be8`](https://github.com/cogitator-ai/Cogitator-AI/commit/2535be865cf32c6b86be122c6145aa93781b7043)]:
  - @cogitator-ai/types@0.89.1
  - @cogitator-ai/core@0.79.1

## 19.4.57

### Patch Changes

- Updated dependencies [[`1349034`](https://github.com/cogitator-ai/Cogitator-AI/commit/13490342cbe2bd9455589273a5cb06cc88e25885)]:
  - @cogitator-ai/core@0.79.0

## 19.4.56

### Patch Changes

- Updated dependencies [[`4483b63`](https://github.com/cogitator-ai/Cogitator-AI/commit/4483b63469c0c43b3a5f496186f56be0e512edfa)]:
  - @cogitator-ai/core@0.78.1

## 19.4.55

### Patch Changes

- Updated dependencies [[`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c), [`25087c3`](https://github.com/cogitator-ai/Cogitator-AI/commit/25087c3b0cac1340a9a3a9d9823045ed0c5a580c)]:
  - @cogitator-ai/types@0.89.0
  - @cogitator-ai/core@0.78.0

## 19.4.54

### Patch Changes

- Updated dependencies [[`ac89cec`](https://github.com/cogitator-ai/Cogitator-AI/commit/ac89cec9ea8d288afd58f7dbbe1531f8425d757a)]:
  - @cogitator-ai/core@0.77.0
  - @cogitator-ai/types@0.88.0

## 19.4.53

### Patch Changes

- Updated dependencies [[`e2f1c87`](https://github.com/cogitator-ai/Cogitator-AI/commit/e2f1c8793df4d1fdb06e9d8a5d0e8be984cbd2d2)]:
  - @cogitator-ai/types@0.87.0
  - @cogitator-ai/core@0.76.0

## 19.4.52

### Patch Changes

- Updated dependencies [[`2bb4941`](https://github.com/cogitator-ai/Cogitator-AI/commit/2bb4941dc40889458575db0893766c233dabaaaf)]:
  - @cogitator-ai/core@0.75.0
  - @cogitator-ai/types@0.86.0

## 19.4.51

### Patch Changes

- Updated dependencies [[`6d5d1d0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6d5d1d056fc6a0a6816b497baef12ac73083660a)]:
  - @cogitator-ai/types@0.85.0
  - @cogitator-ai/core@0.74.0

## 19.4.50

### Patch Changes

- Updated dependencies [[`74439c2`](https://github.com/cogitator-ai/Cogitator-AI/commit/74439c22cce3f000a35a104392b6d290dbb3327d)]:
  - @cogitator-ai/types@0.84.0
  - @cogitator-ai/core@0.73.0

## 19.4.49

### Patch Changes

- Updated dependencies [[`7d6092d`](https://github.com/cogitator-ai/Cogitator-AI/commit/7d6092d211da63b353b138165e23d5dbae362445)]:
  - @cogitator-ai/types@0.83.0
  - @cogitator-ai/core@0.72.0

## 19.4.48

### Patch Changes

- Updated dependencies [[`c826f57`](https://github.com/cogitator-ai/Cogitator-AI/commit/c826f57cd32cd086717a1eb6f7b1c3857dff73b6)]:
  - @cogitator-ai/types@0.82.0
  - @cogitator-ai/core@0.71.0

## 19.4.47

### Patch Changes

- Updated dependencies [[`cb4a7fa`](https://github.com/cogitator-ai/Cogitator-AI/commit/cb4a7fa20594805d6bf150f680185cc07520fec0)]:
  - @cogitator-ai/types@0.81.0
  - @cogitator-ai/core@0.70.0

## 19.4.46

### Patch Changes

- Updated dependencies [[`904f784`](https://github.com/cogitator-ai/Cogitator-AI/commit/904f784cf78c8690e79ae51947920ef4bb836ae4)]:
  - @cogitator-ai/types@0.80.0
  - @cogitator-ai/core@0.69.0

## 19.4.45

### Patch Changes

- Updated dependencies [[`132e94f`](https://github.com/cogitator-ai/Cogitator-AI/commit/132e94f60407232b20ab06d608241460f3fb5a9e)]:
  - @cogitator-ai/types@0.79.0
  - @cogitator-ai/core@0.68.1

## 19.4.44

### Patch Changes

- Updated dependencies [[`773cb9e`](https://github.com/cogitator-ai/Cogitator-AI/commit/773cb9e8f9d943f60bc3387ac3fbc0c9ebb4c130)]:
  - @cogitator-ai/types@0.78.0
  - @cogitator-ai/core@0.68.0

## 19.4.43

### Patch Changes

- Updated dependencies [[`6a4a312`](https://github.com/cogitator-ai/Cogitator-AI/commit/6a4a31247f2eb58eea32d32438187b8ae0ad648c)]:
  - @cogitator-ai/types@0.77.0
  - @cogitator-ai/core@0.67.0

## 19.4.42

### Patch Changes

- Updated dependencies [[`cd16fff`](https://github.com/cogitator-ai/Cogitator-AI/commit/cd16fff8ebadaf53b013371877a47a4546817e3b)]:
  - @cogitator-ai/types@0.76.0
  - @cogitator-ai/core@0.66.0

## 19.4.41

### Patch Changes

- Updated dependencies [[`812796a`](https://github.com/cogitator-ai/Cogitator-AI/commit/812796a9f00163c8827be14a650dc3f59f89d941)]:
  - @cogitator-ai/types@0.75.0
  - @cogitator-ai/core@0.65.0

## 19.4.40

### Patch Changes

- Updated dependencies [[`2da3c07`](https://github.com/cogitator-ai/Cogitator-AI/commit/2da3c07a7409c6785d3dfdac276fa94f5ed8f9f8)]:
  - @cogitator-ai/types@0.74.0
  - @cogitator-ai/core@0.64.0

## 19.4.39

### Patch Changes

- Updated dependencies [[`c5539d4`](https://github.com/cogitator-ai/Cogitator-AI/commit/c5539d41dc8611d9d8fae77a8e2b35f948f68bd1)]:
  - @cogitator-ai/types@0.73.0
  - @cogitator-ai/core@0.63.1

## 19.4.38

### Patch Changes

- Updated dependencies [[`7d96a55`](https://github.com/cogitator-ai/Cogitator-AI/commit/7d96a55a376770d0cce4d1d220fdad53f493b5bd)]:
  - @cogitator-ai/types@0.72.0
  - @cogitator-ai/core@0.63.0

## 19.4.37

### Patch Changes

- Updated dependencies [[`a19a0d6`](https://github.com/cogitator-ai/Cogitator-AI/commit/a19a0d6c3d1dfd281e336dea6e5307b20af1a34b)]:
  - @cogitator-ai/core@0.62.0
  - @cogitator-ai/types@0.71.0

## 19.4.36

### Patch Changes

- Updated dependencies [[`213e3fb`](https://github.com/cogitator-ai/Cogitator-AI/commit/213e3fba0f0ed9a1290fdd1499dd4a0e4101b6e2)]:
  - @cogitator-ai/types@0.70.0
  - @cogitator-ai/core@0.61.1

## 19.4.35

### Patch Changes

- Updated dependencies [[`091fa9e`](https://github.com/cogitator-ai/Cogitator-AI/commit/091fa9e659341bc0f39344e46ec0c56ba0338f83)]:
  - @cogitator-ai/types@0.69.0
  - @cogitator-ai/core@0.61.0

## 19.4.34

### Patch Changes

- Updated dependencies [[`8b099ce`](https://github.com/cogitator-ai/Cogitator-AI/commit/8b099ce06be7587aa7e350a0c3986eeb057c526e)]:
  - @cogitator-ai/types@0.68.0
  - @cogitator-ai/core@0.60.3

## 19.4.33

### Patch Changes

- Updated dependencies [[`4c4ad3a`](https://github.com/cogitator-ai/Cogitator-AI/commit/4c4ad3a898675f7730236d1b2c6482b2fe108b32)]:
  - @cogitator-ai/types@0.67.0
  - @cogitator-ai/core@0.60.2

## 19.4.32

### Patch Changes

- Updated dependencies [[`9b5004a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9b5004a447439427e934531f0ed7c4668f41ad30)]:
  - @cogitator-ai/types@0.66.0
  - @cogitator-ai/core@0.60.1

## 19.4.31

### Patch Changes

- Updated dependencies [[`c2abc6b`](https://github.com/cogitator-ai/Cogitator-AI/commit/c2abc6be10fb86aa696b324e3c170efd0e8f7899), [`c2abc6b`](https://github.com/cogitator-ai/Cogitator-AI/commit/c2abc6be10fb86aa696b324e3c170efd0e8f7899)]:
  - @cogitator-ai/types@0.65.0
  - @cogitator-ai/core@0.60.0

## 19.4.30

### Patch Changes

- Updated dependencies [[`e979cea`](https://github.com/cogitator-ai/Cogitator-AI/commit/e979cea3c2031e03c03adcf34eba97c1a8c8c698)]:
  - @cogitator-ai/core@0.59.0
  - @cogitator-ai/types@0.64.0

## 19.4.29

### Patch Changes

- Updated dependencies [[`6cdb9e0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdb9e049b6be5f2257cb52e84caaff1ff129357), [`6cdb9e0`](https://github.com/cogitator-ai/Cogitator-AI/commit/6cdb9e049b6be5f2257cb52e84caaff1ff129357)]:
  - @cogitator-ai/core@0.58.0
  - @cogitator-ai/types@0.63.0

## 19.4.28

### Patch Changes

- Updated dependencies [[`2d00dd2`](https://github.com/cogitator-ai/Cogitator-AI/commit/2d00dd2dda98ab9aa59c1c7d38ad96b652d7979f)]:
  - @cogitator-ai/types@0.62.0
  - @cogitator-ai/core@0.57.0

## 19.4.27

### Patch Changes

- Updated dependencies []:
  - @cogitator-ai/core@0.56.4

## 19.4.26

### Patch Changes

- Updated dependencies [[`a11b786`](https://github.com/cogitator-ai/Cogitator-AI/commit/a11b78613707a9092d7f0c49ed6982f239368e34)]:
  - @cogitator-ai/types@0.61.0
  - @cogitator-ai/core@0.56.3

## 19.4.25

### Patch Changes

- Updated dependencies [[`3f81cdb`](https://github.com/cogitator-ai/Cogitator-AI/commit/3f81cdb928c80f4c70548911d4e6fd07cf2b1e52)]:
  - @cogitator-ai/types@0.60.0
  - @cogitator-ai/core@0.56.2

## 19.4.24

### Patch Changes

- Updated dependencies [[`e205fef`](https://github.com/cogitator-ai/Cogitator-AI/commit/e205fefeeabd060cf84e5a4b125c4c64e42d57c3)]:
  - @cogitator-ai/types@0.59.0
  - @cogitator-ai/core@0.56.1

## 19.4.23

### Patch Changes

- Updated dependencies [[`a99a45a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a99a45a28af69326c4fc5e5453ccf188db85f682)]:
  - @cogitator-ai/types@0.58.0
  - @cogitator-ai/core@0.56.0

## 19.4.22

### Patch Changes

- Updated dependencies [[`dedb431`](https://github.com/cogitator-ai/Cogitator-AI/commit/dedb4311ba307f4023d32c4e1391a4b166a58b76)]:
  - @cogitator-ai/types@0.57.0
  - @cogitator-ai/core@0.55.0

## 19.4.21

### Patch Changes

- Updated dependencies [[`855d1bc`](https://github.com/cogitator-ai/Cogitator-AI/commit/855d1bc54282a487a4770e233091040831f05627)]:
  - @cogitator-ai/types@0.56.0
  - @cogitator-ai/core@0.54.0

## 19.4.20

### Patch Changes

- Updated dependencies [[`d9caa65`](https://github.com/cogitator-ai/Cogitator-AI/commit/d9caa654df5b716feee2b66d46e3b8b717949c51), [`e83c1ef`](https://github.com/cogitator-ai/Cogitator-AI/commit/e83c1efd7788d1df6b78e818599210e2b99153a7)]:
  - @cogitator-ai/types@0.55.0
  - @cogitator-ai/core@0.53.0

## 19.4.19

### Patch Changes

- Updated dependencies [[`c29c8a0`](https://github.com/cogitator-ai/Cogitator-AI/commit/c29c8a00c9fce4a22af1c697246f065045a2f014)]:
  - @cogitator-ai/types@0.54.0
  - @cogitator-ai/core@0.52.0

## 19.4.18

### Patch Changes

- Updated dependencies [[`99ceb01`](https://github.com/cogitator-ai/Cogitator-AI/commit/99ceb0107f7403fba0a95e31fd2d10b743144a03)]:
  - @cogitator-ai/types@0.53.0
  - @cogitator-ai/core@0.51.0

## 19.4.17

### Patch Changes

- Updated dependencies [[`85d05b2`](https://github.com/cogitator-ai/Cogitator-AI/commit/85d05b20fe48738ee6ddcea83a043bb890b6d077)]:
  - @cogitator-ai/types@0.52.0
  - @cogitator-ai/core@0.50.0

## 19.4.16

### Patch Changes

- Updated dependencies [[`c46adb9`](https://github.com/cogitator-ai/Cogitator-AI/commit/c46adb9429ef9686697a020d4d97634c907117d0)]:
  - @cogitator-ai/types@0.51.0
  - @cogitator-ai/core@0.49.0

## 19.4.15

### Patch Changes

- Updated dependencies [[`92bcc11`](https://github.com/cogitator-ai/Cogitator-AI/commit/92bcc119e71742eaf2a4a3bffdeceaa18b153e5d)]:
  - @cogitator-ai/types@0.50.0
  - @cogitator-ai/core@0.48.0

## 19.4.14

### Patch Changes

- Updated dependencies [[`db16bbc`](https://github.com/cogitator-ai/Cogitator-AI/commit/db16bbc5f7c49b052382ea8dd4c0ba597216d913), [`db16bbc`](https://github.com/cogitator-ai/Cogitator-AI/commit/db16bbc5f7c49b052382ea8dd4c0ba597216d913)]:
  - @cogitator-ai/types@0.49.0
  - @cogitator-ai/core@0.47.0

## 19.4.13

### Patch Changes

- Updated dependencies [[`b42f62e`](https://github.com/cogitator-ai/Cogitator-AI/commit/b42f62ecd300cd945c42a91014b1297bc4e10c43)]:
  - @cogitator-ai/core@0.46.0
  - @cogitator-ai/types@0.48.0

## 19.4.12

### Patch Changes

- Updated dependencies [[`ed48837`](https://github.com/cogitator-ai/Cogitator-AI/commit/ed4883796a82b5f2b832a5bb45ba861fb0b17f45)]:
  - @cogitator-ai/core@0.45.0
  - @cogitator-ai/types@0.47.0

## 19.4.11

### Patch Changes

- Updated dependencies [[`f68ebd8`](https://github.com/cogitator-ai/Cogitator-AI/commit/f68ebd892ee493279058212105381e8acb73b70e)]:
  - @cogitator-ai/core@0.44.0
  - @cogitator-ai/types@0.46.0

## 19.4.10

### Patch Changes

- Updated dependencies [[`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b), [`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b), [`c899f39`](https://github.com/cogitator-ai/Cogitator-AI/commit/c899f39352baa90d8b047bb5dea95d9c0279389b)]:
  - @cogitator-ai/core@0.43.0
  - @cogitator-ai/types@0.45.0

## 19.4.9

### Patch Changes

- Updated dependencies [[`b5c11eb`](https://github.com/cogitator-ai/Cogitator-AI/commit/b5c11eb5368f52169273527c2ea6f16e83ab8b22)]:
  - @cogitator-ai/types@0.44.0
  - @cogitator-ai/core@0.42.0

## 19.4.8

### Patch Changes

- Updated dependencies [[`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765), [`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765), [`8524d15`](https://github.com/cogitator-ai/Cogitator-AI/commit/8524d1557e03b856de9dd2ec9bccfce91ab74765)]:
  - @cogitator-ai/core@0.41.0
  - @cogitator-ai/types@0.43.0

## 19.4.7

### Patch Changes

- Updated dependencies [[`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd), [`06ea6ec`](https://github.com/cogitator-ai/Cogitator-AI/commit/06ea6ec3eb96b4530d5f90f255c2e3abe630dfbd)]:
  - @cogitator-ai/types@0.42.0
  - @cogitator-ai/core@0.40.0

## 19.4.6

### Patch Changes

- [#199](https://github.com/cogitator-ai/Cogitator-AI/pull/199) [`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a) - Packages declare `"sideEffects": false`, so bundlers can leave out the modules an app does not use. None of them runs code at import time that depends on being kept. The repository URL in each package.json uses the `git+https` form npm expects.
- Updated dependencies [[`fd99224`](https://github.com/cogitator-ai/Cogitator-AI/commit/fd992243b89f3941f76c2acb607b59468a35480a)]:
  - @cogitator-ai/core@0.39.1
  - @cogitator-ai/types@0.41.1

## 19.4.5

### Patch Changes

- Updated dependencies [[`9a31e38`](https://github.com/cogitator-ai/Cogitator-AI/commit/9a31e3897e0992061744bbcc5cf4075db2848b77), [`fba532a`](https://github.com/cogitator-ai/Cogitator-AI/commit/fba532a5fadc4d193f855c8aee0b44f48f9e0619)]:
  - @cogitator-ai/types@0.41.0
  - @cogitator-ai/core@0.39.0

## 19.4.4

### Patch Changes

- Updated dependencies [[`6f09cc8`](https://github.com/cogitator-ai/Cogitator-AI/commit/6f09cc8b941ea02fd8dff1cc2f28c16b22783292), [`6f09cc8`](https://github.com/cogitator-ai/Cogitator-AI/commit/6f09cc8b941ea02fd8dff1cc2f28c16b22783292)]:
  - @cogitator-ai/core@0.38.0
  - @cogitator-ai/types@0.40.0

## 19.4.3

### Patch Changes

- Updated dependencies [[`82aeef6`](https://github.com/cogitator-ai/Cogitator-AI/commit/82aeef692bf1d08a6b9c21adc3fdcd5437f8285e), [`82aeef6`](https://github.com/cogitator-ai/Cogitator-AI/commit/82aeef692bf1d08a6b9c21adc3fdcd5437f8285e)]:
  - @cogitator-ai/core@0.37.0
  - @cogitator-ai/types@0.39.0

## 19.4.2

### Patch Changes

- Updated dependencies [[`d1a874c`](https://github.com/cogitator-ai/Cogitator-AI/commit/d1a874ce75b702eea77ca2a24945f383e8b63198)]:
  - @cogitator-ai/core@0.36.0
  - @cogitator-ai/types@0.38.0

## 19.4.1

### Patch Changes

- Updated dependencies [[`95d5866`](https://github.com/cogitator-ai/Cogitator-AI/commit/95d58666629772419cf200daf120542cbe9289fa), [`95d5866`](https://github.com/cogitator-ai/Cogitator-AI/commit/95d58666629772419cf200daf120542cbe9289fa)]:
  - @cogitator-ai/core@0.35.0
  - @cogitator-ai/types@0.37.0

## 19.4.0

### Minor Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - `MCPServer` and `SelfModifyingAgent` run tool calls through `cogitator.invokeTool()` instead of calling `execute` directly, so approval, the guardrails, the sandbox and `tool.timeout` apply as in an agent run.

  - `MCPServer` asks for a tool that needs approval through MCP elicitation, and refuses it with a clear `isError` result when the client cannot be asked. Before, `serveMCPTools([...builtinTools])` over HTTP ran `exec` on the host without anyone approving it. The new `toolInvoker` option takes your Cogitator so its sandbox manager and guardrails are used, and `serveAgents` uses its host for that. Arguments are still parsed exactly once.
  - `SelfModifyingAgent` takes `toolInvoker` and `onApproval`. A call nobody approves is refused and the model is told why, a sandboxed tool runs in the sandbox, and a tool whose parameters are a JSON schema (for example from `fromAISDKTool`) runs instead of failing the whole run with `safeParse is not a function`. `close()` releases the Cogitator the agent creates when no `toolInvoker` is given.

### Patch Changes

- [#136](https://github.com/cogitator-ai/Cogitator-AI/pull/136) [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281) - CommonJS consumers can load the packages again. The exports maps only had an `import` condition, so `require('@cogitator-ai/core')` from NestJS, Jest in CommonJS mode or a script outside `"type": "module"` failed with `ERR_PACKAGE_PATH_NOT_EXPORTED`, although Node 22.12+ can `require()` these ES modules. Every entry now ends with a `default` condition pointing at the same file.
- Updated dependencies [[`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281), [`9593a4a`](https://github.com/cogitator-ai/Cogitator-AI/commit/9593a4a09422e082c619d991cafdfaf42bf20281)]:
  - @cogitator-ai/core@0.34.0
  - @cogitator-ai/types@0.36.0

## 19.3.8

### Patch Changes

- Updated dependencies [[`151d675`](https://github.com/cogitator-ai/Cogitator-AI/commit/151d6758803e4f01f79bb1546784010aa702493e)]:
  - @cogitator-ai/types@0.35.0

## 19.3.7

### Patch Changes

- Updated dependencies [[`3750d25`](https://github.com/cogitator-ai/Cogitator-AI/commit/3750d2597c58c2aa7654a1d842f28489d29dc774)]:
  - @cogitator-ai/types@0.34.0

## 19.3.6

### Patch Changes

- Updated dependencies [[`561f0be`](https://github.com/cogitator-ai/Cogitator-AI/commit/561f0beb7c33c9f1fb214c2bc205a5f2f9347af2)]:
  - @cogitator-ai/types@0.33.2

## 19.3.5

### Patch Changes

- Updated dependencies [[`0caa714`](https://github.com/cogitator-ai/Cogitator-AI/commit/0caa714e0d52b0effb983f63c5edca499a22235b)]:
  - @cogitator-ai/types@0.33.1

## 19.3.4

### Patch Changes

- Updated dependencies [[`7886808`](https://github.com/cogitator-ai/Cogitator-AI/commit/7886808f11282b2d3a0c6820ba593417865f9139)]:
  - @cogitator-ai/types@0.33.0

## 19.3.3

### Patch Changes

- Updated dependencies [[`77087fc`](https://github.com/cogitator-ai/Cogitator-AI/commit/77087fc85bc28235ec36bf39b90da8bc138d0e80)]:
  - @cogitator-ai/types@0.32.0

## 19.3.2

### Patch Changes

- [#110](https://github.com/cogitator-ai/Cogitator-AI/pull/110) [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406) - Close the code scanning findings that were real. `webScrape` reads HTML with a linear tokenizer instead of chained regular expressions, so a hostile page can no longer block the event loop (200 KB of unclosed tags took over 20 seconds). It decodes each entity once (an escaped `&amp;lt;` no longer turns into `<`), treats `script` and `style` content as raw text the way browsers do, keeps a `>` inside a quoted attribute in its tag, matches `.class` selectors by class name and nested elements by depth, puts multi-line link text on one line, and drops `javascript:`, `data:` and `vbscript:` links in any letter case. A run or swarm timeout beyond what a timer can hold (about 24.8 days) no longer aborts the run at once, and the HTTP adapters refuse such a swarm `timeout` with 400. The `random_string` tool picks characters without modulo bias. Regular expressions that ran in polynomial time on crafted input (env interpolation, JSON fences, model ids, the injection classifier, the knowledge graph query tokenizer and others) are now linear. The a2a error log passes its context as an argument instead of building the format string from it.
- Updated dependencies [[`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406), [`a74da9a`](https://github.com/cogitator-ai/Cogitator-AI/commit/a74da9aa11d338175c7a929fedb98d887e078406)]:
  - @cogitator-ai/types@0.31.0

## 19.3.1

### Patch Changes

- [`aaa4a1e`](https://github.com/cogitator-ai/Cogitator-AI/commit/aaa4a1e656e70f749fd72f3d64c4210f1ee3ca79) - Reject generated tools whose code does not compile, and repair code a model escaped twice. A compile error in the sandbox was reported as an error thrown by the tool, so the validator accepted a tool that could never run as long as its checks allowed a descriptive error. Code that arrives on one line with literal `\n` sequences is now unescaped once when that makes it compile.

## 19.3.0

### Minor Changes

- [`01a3d51`](https://github.com/cogitator-ai/Cogitator-AI/commit/01a3d514aa1795bdbeb6d10a9ecd0ab44396df97) - Correct generated tools are no longer rejected, and a generated tool is reused instead of generated again.

  - `ToolValidator` follows the reviewer's verdict. Any note in a review's `securityIssues` or `logicIssues` used to make the tool invalid and drop its score to 0, even when the review approved it, so with the default `requireLLMValidation: true` real models failed tools on minor remarks and the agent ran without one. An approving review now keeps the tool valid and its notes become `suggestions`. A review that recommends `revise` or `reject` still makes the tool invalid. Static security checks and failed sandbox tests stay authoritative whatever the review says.
  - Without explicit test cases, the validator no longer requires a tool to succeed on synthesized placeholder input (such as `'test'` for every string), which failed tools that reject malformed input as the generation prompt asks. Synthesized inputs now only prove the tool runs. The generator asks the model for a few valid example inputs, and those must succeed.
  - A generated tool is described by what it does. Its description used to be the gap text ("No available tool to compute ..."), so the next gap analysis decided the capability was still missing and generated a duplicate. The model now writes the description, an empty one or a copy of the gap text falls back to the gap's `requiredCapability`, and the gap analysis prompt says that listed tools, including generated ones, cover their capability.
  - Gap analysis sees the agent's instructions (`GapAnalyzer.analyze(input, tools, { instructions })`, passed by `SelfModifyingAgent`), so a task the instructions require a tool for counts as a gap.
  - New `config.maxInternalTokens` on `SelfModifyingAgent`, and `maxTokens` on `GapAnalyzer`, `ToolGenerator`, `ToolValidator`, `CapabilityAnalyzer` and `ParameterOptimizer`, bound the output tokens of their internal LLM calls, so reasoning models no longer spend minutes on them.

### Patch Changes

- Updated dependencies [[`063ee72`](https://github.com/cogitator-ai/Cogitator-AI/commit/063ee7289ebb670da69951b93843652bbf0465b2)]:
  - @cogitator-ai/types@0.30.0

## 19.2.1

### Patch Changes

- 7ff75dd: `ToolSandbox` no longer counts worker start-up against `maxExecutionTime`. The limit used to start before the worker thread was spawned, so on a loaded machine (where a worker can take hundreds of milliseconds to boot) tools with short limits timed out before running a single line. The limit now starts once the worker is online, with a separate 10 s guard for a worker that never starts. A tool that hits the limit is always reported as a timeout, never as an error thrown by the tool, so `allowThrow` test cases no longer pass for tools that hang.

## 19.2.0

### Minor Changes

- aef2008: `metaReasoning.modeProfiles` accepts profiles for only some modes and only some fields (`MetaReasoningOverrides`, `ModeProfileOverrides`); each is merged over the default profile of its mode, so a partial profile no longer drops the mode's other fields. `mergeModeProfiles` is exported.

### Patch Changes

- Updated dependencies [9175c69]
- Updated dependencies [e70e482]
- Updated dependencies [8d520c0]
- Updated dependencies [1993d56]
- Updated dependencies [c117071]
- Updated dependencies [b8c9eca]
- Updated dependencies [9175c69]
- Updated dependencies [db2e373]
- Updated dependencies [e2da4f9]
- Updated dependencies [e2da4f9]
- Updated dependencies [e2da4f9]
- Updated dependencies [6b7e672]
- Updated dependencies [ae26101]
  - @cogitator-ai/types@0.29.0

## 19.1.3

### Patch Changes

- Updated dependencies [0ef09fc]
- Updated dependencies [6b16db1]
- Updated dependencies [57ac053]
- Updated dependencies [b8c7c3d]
- Updated dependencies [35701f9]
  - @cogitator-ai/types@0.28.0

## 19.1.2

### Patch Changes

- Updated dependencies [0933009]
- Updated dependencies [0933009]
- Updated dependencies [0933009]
- Updated dependencies [7bee3ef]
- Updated dependencies [7bee3ef]
- Updated dependencies [4964fb6]
  - @cogitator-ai/types@0.27.0

## 19.1.1

### Patch Changes

- Updated dependencies [9ff5a06]
- Updated dependencies [ed996c4]
  - @cogitator-ai/types@0.26.0

## 19.1.0

### Minor Changes

- 126bd47: No more model `'default'`. Components called their LLM with the literal model name `'default'` when none was given, which every backend except Google rejected with a 404, and a checkpoint without a model switched the running agent to it. **Breaking:** `GapAnalyzer`, `ToolGenerator` and `ParameterOptimizer` require `model`; `ToolValidator` and `CapabilityAnalyzer` require it when they call an LLM; `SelfModifyingAgent` requires the agent to set a model; `llmChat()` takes a required `model`. Rollback keeps the current model when a checkpoint has none.

### Patch Changes

- Updated dependencies [c4a4252]
- Updated dependencies [f134b01]
- Updated dependencies [6404340]
- Updated dependencies [c1cd7a1]
- Updated dependencies [f36a121]
  - @cogitator-ai/types@0.25.0

## 19.0.0

### Major Changes

- **Breaking:** requires Node.js 22.12 or newer (Node 20 reached end of life).

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.24.0

## 18.0.0

### Major Changes

- Fixed a critical sandbox escape. Generated tools could reach the worker's `process` through host-realm constructors: Array["constr"+"uctor"]("return process")() gave getBuiltinModule('child_process') and the full process.env (95 vars, including API keys). Verified against the previous code. The sandbox is rewritten: a fresh vm context with no host objects, JSON-only boundary, code generation disabled, empty worker env. Other fixes: generated tools never became 'active' (getGeneratedTools always empty); tools were stored before the constraint check and never loaded in later runs; toJSON nested the whole JSON schema inside properties; llm.complete ignored the model; every config_change was rejected and triggered a rollback because tool-only safety rules were applied to it (added SafetyConstraint.appliesTo in types); the parameter optimizer never learned (recordOutcome never called, nothing ever adopted); LLM candidate configs with hallucinated models were applied unvalidated; meta-reasoning ignored config.triggers, accepted recommendations with no confidence and its parameter adjustments did nothing; the run loop re-ran the agent up to 10 times for any answer under 50 characters; config.enabled was ignored; concurrent runs shared one context; agent temperature/maxTokens and the provider prefix were ignored; tool args were not schema-validated; on() handlers were typed `never`. The validator flagged RegExp.exec as shell execution, and its generated test cases contradicted each other, so correct tools were rejected. READMEs/docs were fixed (broken Quick Start, wrong method names and signatures).

  **Breaking changes**
  - SelfModifyingAgent.on() now returns an unsubscribe function, and handlers are typed per event via SelfModifyingEventDataMap (previously typed `never`).
  - ToolContext.agentId passed to tools is agent.id (matches core), not agent.name.
  - Short answers no longer trigger repeated agent runs. Meta-reasoning only intervenes on incomplete steps (empty or truncated answer).
  - Architecture evolution only changes the model when the new availableModels option is set. The baseline reflectionDepth is 0. toolStrategy 'parallel'/'adaptive' now runs tool calls concurrently.
  - Default safety constraints now carry appliesTo ['tool_generation','tool_creation'], so config changes are no longer checked against them.
  - ToolGenerator.generateQuick returns null when no valid tool is produced (previously returned the failed tool).

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.23.0

## 17.0.18

### Patch Changes

- Comprehensive audit: ~560 bugs fixed across 16 packages

  Second-pass audit of all major packages with deep source review,
  automated fixes, and test updates. Key security fixes include SSRF
  protection (rag, a2a), sandbox escape prevention via worker_threads
  (self-modifying), broken MD5/Ed25519 crypto (wasm-tools), prototype
  chain bypass (server adapters), and MCP input schema validation.
  - memory: 58 fixes (adapters try/catch, embedding retry/timeout, knowledge graph UNION ALL, BM25 inverted index)
  - workflows: ~100 fixes (concurrency enforcement, cancel/abort wiring, cron double-fire race, setTimeout overflow)
  - swarms: ~70 fixes (Redis atomic writes via Lua, pipeline goto guard, approval Promise hang, delegation race)
  - rag: 31 fixes (SSRF protection, PDF splitPages rewrite, recursive chunker offsets, MMR lambda wiring)
  - a2a: 24 fixes (busy-loop fix, HMAC nested fields, SSRF IPv6 bypass, auth enforcement, Redis atomic update)
  - voice: 45 fixes (VAD race serialization, Deepgram timeout, TTS safe body access, SileroVAD dispose)
  - browser: 41 fixes (stealth flags controllable, smartSelect crash, path traversal, screenshot dimensions)
  - neuro-symbolic: 58 fixes (semicolon lexer, PRNG OOB, Ed25519 curve math, extractJSON string-aware, plan repair)
  - self-modifying: 63 fixes (worker_threads sandbox, safety constraints enforced, dead triggers wired, shouldAdopt logic)
  - wasm-tools: 27 fixes (MD5 BigInt padding, CSPRNG keygen, plugin leak, extism API fix, serialization queue)
  - mcp: 17 fixes (per-request transport, Zod raw shape inputSchema, body size limit, callTool all content blocks)
  - server adapters: 26 fixes (Object.hasOwn prototype bypass, error masking, abort signal, CORS credentials)
  - types: allowReverseTraversal, baseUrl, dimensions fields added
  - CI: retired models updated, http.test.ts mocked, TEST_MODEL upgraded to gpt-oss:20b

- Updated dependencies
  - @cogitator-ai/core@0.19.4
  - @cogitator-ai/neuro-symbolic@15.1.16
  - @cogitator-ai/types@0.22.3

## 17.0.17

### Patch Changes

- Republish packages with resolved internal dependency versions so npm installs do not receive workspace protocol dependencies.
- Updated dependencies
  - @cogitator-ai/core@0.19.3
  - @cogitator-ai/neuro-symbolic@15.1.15

## 17.0.16

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.19.2
  - @cogitator-ai/types@0.22.2
  - @cogitator-ai/neuro-symbolic@15.1.14

## 17.0.15

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.19.1
  - @cogitator-ai/types@0.22.1
  - @cogitator-ai/neuro-symbolic@15.1.13

## 17.0.14

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.18.7
  - @cogitator-ai/neuro-symbolic@15.1.12

## 17.0.13

### Patch Changes

- fix: pass model name through to all internal LLM calls instead of hardcoded 'default'

  All internal callLLM methods in tool-generator, tool-validator, gap-analyzer,
  parameter-optimizer, and capability-analyzer were hardcoding model: 'default'
  which broke with OllamaBackend. Now correctly pipes agent.model to all components.

## 17.0.12

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.18.6
  - @cogitator-ai/neuro-symbolic@15.1.11

## 17.0.11

### Patch Changes

- fix(types): audit — 13 bugs/type-safety issues fixed, dead code removed
  - Added missing `responseFormat` to `SerializedAgentConfig`
  - Fixed `DurationString` type (removed useless `| string` union)
  - Added `coherence` field to `TraceMetrics`
  - Removed duplicate config fields in `MetaReasoningConfig`
  - Renamed `turnDuration` to `maxTokensPerTurn` in `DebateConfig`
  - Narrowed `NegotiationTerm.value` to `string | number | boolean`
  - Typed `CapturedPrompt.tools` as `ToolSchema[]`
  - Made `GraphStats` Record fields Partial
  - Removed dead duplicate fields from `MetaAssessment` and `ModificationValidationResult`
  - Removed unused `ProposedActionType`

- Updated dependencies
  - @cogitator-ai/types@0.21.3
  - @cogitator-ai/core@0.18.5
  - @cogitator-ai/neuro-symbolic@15.1.10

## 17.0.10

### Patch Changes

- fix(self-modifying): audit — 25+ bugs fixed, +22 tests, docs updated

  Critical: executeAgentStep stub now delegates to LLM, getAvailableTools returns actual tools,
  tool compilation routed through sandbox, constructor escape pattern blocked, periodic trigger added.

  High: requiresAdaptation derived from assessment, detached array bug in MetaReasoner fixed,
  memory leak via cleanupRun, unsandboxed timeout added.

  Medium: balanced-brace JSON extraction replaces greedy regex, AND/OR precedence fixed,
  deep config merging, custom constraint deduplication, event emitter error isolation.

## 17.0.9

### Patch Changes

- @cogitator-ai/core@0.18.4
- @cogitator-ai/neuro-symbolic@15.1.9

## 17.0.8

### Patch Changes

- @cogitator-ai/core@0.18.3
- @cogitator-ai/neuro-symbolic@15.1.8

## 17.0.7

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.21.1
  - @cogitator-ai/core@0.18.2
  - @cogitator-ai/neuro-symbolic@15.1.7

## 17.0.6

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.18.1
  - @cogitator-ai/neuro-symbolic@15.1.6

## 17.0.5

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @cogitator-ai/core@0.18.0
  - @cogitator-ai/types@0.20.0
  - @cogitator-ai/neuro-symbolic@15.1.5

## 17.0.3

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.17.4
  - @cogitator-ai/types@0.19.2
  - @cogitator-ai/neuro-symbolic@15.1.3

## 17.0.2

### Patch Changes

- Configure GitHub Packages publishing
  - Add GitHub Packages registry configuration to all packages
  - Add integration tests for LLM backends (OpenAI, Anthropic, Google, Ollama)
  - Add comprehensive context-manager tests

- Updated dependencies
  - @cogitator-ai/core@0.17.3
  - @cogitator-ai/types@0.19.1
  - @cogitator-ai/neuro-symbolic@15.1.2

## 17.0.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.17.2
  - @cogitator-ai/neuro-symbolic@15.1.1

## 17.0.0

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @cogitator-ai/neuro-symbolic@15.1.0

## 16.0.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.19.0
  - @cogitator-ai/core@0.17.1
  - @cogitator-ai/neuro-symbolic@15.0.1

## 16.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.17.0
  - @cogitator-ai/types@0.18.0
  - @cogitator-ai/neuro-symbolic@15.0.0

## 15.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.16.0
  - @cogitator-ai/types@0.17.0
  - @cogitator-ai/neuro-symbolic@14.0.0

## 14.0.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/neuro-symbolic@13.0.1

## 14.0.0

### Patch Changes

- Updated dependencies [6b09d54]
  - @cogitator-ai/core@0.15.0
  - @cogitator-ai/types@0.16.0
  - @cogitator-ai/neuro-symbolic@13.0.0

## 13.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.14.0
  - @cogitator-ai/types@0.15.0
  - @cogitator-ai/neuro-symbolic@12.0.0

## 12.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.13.0
  - @cogitator-ai/types@0.14.0
  - @cogitator-ai/neuro-symbolic@11.0.0

## 11.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.12.0
  - @cogitator-ai/types@0.13.0
  - @cogitator-ai/neuro-symbolic@10.0.0

## 10.0.1

### Patch Changes

- @cogitator-ai/core@0.11.5
- @cogitator-ai/neuro-symbolic@9.1.1

## 10.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/neuro-symbolic@9.1.0

## 9.0.1

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.12.0
  - @cogitator-ai/core@0.11.4
  - @cogitator-ai/neuro-symbolic@9.0.1

## 9.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.11.0
  - @cogitator-ai/core@0.11.3
  - @cogitator-ai/neuro-symbolic@9.0.0

## 8.0.2

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.10.1
  - @cogitator-ai/core@0.11.2
  - @cogitator-ai/neuro-symbolic@8.0.2

## 8.0.1

### Patch Changes

- @cogitator-ai/core@0.11.1
- @cogitator-ai/neuro-symbolic@8.0.1

## 8.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/core@0.11.0
  - @cogitator-ai/neuro-symbolic@8.0.0

## 7.0.0

### Patch Changes

- Updated dependencies [58a7271]
  - @cogitator-ai/core@0.10.0
  - @cogitator-ai/types@0.10.0
  - @cogitator-ai/neuro-symbolic@7.0.0

## 6.0.0

### Patch Changes

- Updated dependencies
  - @cogitator-ai/types@0.9.0
  - @cogitator-ai/core@0.9.0
  - @cogitator-ai/neuro-symbolic@6.0.0

## 5.0.0

### Patch Changes

- Updated dependencies [faed1e7]
  - @cogitator-ai/core@0.8.0
  - @cogitator-ai/types@0.8.1
  - @cogitator-ai/neuro-symbolic@5.0.0

## 4.0.0

### Patch Changes

- Updated dependencies [70679b8]
- Updated dependencies [2f599f0]
- Updated dependencies [10956ae]
- Updated dependencies [218d91f]
  - @cogitator-ai/core@0.7.0
  - @cogitator-ai/types@0.8.0
  - @cogitator-ai/neuro-symbolic@4.0.0

## 3.0.1

### Patch Changes

- Updated dependencies [29ce518]
  - @cogitator-ai/core@0.6.1
  - @cogitator-ai/neuro-symbolic@3.0.1

## 3.0.0

### Patch Changes

- Updated dependencies [a7c2b43]
  - @cogitator-ai/core@0.6.0
  - @cogitator-ai/types@0.7.0
  - @cogitator-ai/neuro-symbolic@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [004cce0]
  - @cogitator-ai/neuro-symbolic@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [f874e69]
  - @cogitator-ai/core@0.5.0
  - @cogitator-ai/types@0.6.0
  - @cogitator-ai/neuro-symbolic@2.0.0

## 1.0.0

### Minor Changes

- 05de0f1: feat(self-modifying): add Self-Modifying Agents package

  Initial release of @cogitator-ai/self-modifying with comprehensive capabilities:

  **Tool Self-Generation**
  - GapAnalyzer: Detects missing capabilities by comparing user intent with available tools
  - ToolGenerator: LLM-based synthesis of new tools at runtime
  - ToolValidator: Security scanning + correctness validation
  - ToolSandbox: Safe execution environment for generated tools
  - InMemoryGeneratedToolStore: Persistence and learning from tool usage

  **Meta-Reasoning**
  - MetaReasoner: Core metacognitive layer monitoring agent's reasoning
  - StrategySelector: Dynamic reasoning mode switching (analytical, creative, systematic, etc.)
  - ObservationCollector: Real-time metrics gathering for reasoning quality

  **Architecture Evolution**
  - CapabilityAnalyzer: Task profiling and complexity estimation
  - EvolutionStrategy: Selection algorithms (UCB, Thompson sampling, epsilon-greedy)
  - ParameterOptimizer: Multi-armed bandit optimization for model parameters

  **Constraints & Safety**
  - ModificationValidator: Constraint checking for all self-modifications
  - RollbackManager: Checkpoint and undo system for safe experimentation
  - Default safety constraints preventing arbitrary code execution and infinite loops

  **Event System**
  - SelfModifyingEventEmitter: Observability events for all self-modification activities

  Also adds new types to @cogitator-ai/types for self-modifying capabilities.

### Patch Changes

- feat(causal): add causal reasoning engine

  Implement full causal reasoning framework based on Pearl's Ladder of Causation:

  **Causal Graphs**
  - CausalGraphImpl with Map-based storage
  - CausalGraphBuilder fluent API
  - Node/edge operations (parents, children, ancestors, descendants)
  - Path finding with strength accumulation
  - Cycle detection and Markov blanket computation

  **Inference Engine**
  - D-separation algorithm (Bayes-Ball)
  - Backdoor and frontdoor adjustment criteria
  - Interventional effect computation
  - Average Treatment Effect (ATE) estimation
  - Effect identifiability checking

  **Counterfactual Reasoning**
  - Three-phase algorithm: Abduction → Action → Prediction
  - Structural equation evaluation (linear/logistic)
  - Counterfactual query handling

  **Causal Discovery**
  - LLM-based causal extraction from tool results
  - Hypothesis generation from traces
  - Counterfactual validation via forking
  - Pattern recognition and evidence accumulation

  **Types**
  - CausalNode, CausalEdge, CausalGraph interfaces
  - CausalRelationType: causes, enables, prevents, mediates, confounds, moderates
  - InterventionQuery and CounterfactualQuery types
  - StructuralEquation with linear/logistic/custom support

  **Fixes**
  - self-modifying: Fix test API compatibility issues

- Updated dependencies
- Updated dependencies [05de0f1]
- Updated dependencies [fb21b64]
- Updated dependencies [05de0f1]
  - @cogitator-ai/core@0.4.0
  - @cogitator-ai/types@0.5.0
  - @cogitator-ai/neuro-symbolic@1.0.0
