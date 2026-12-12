#!/usr/bin/env python3
"""
Independent WASM binary determinism audit for FORGE ARENA P0 (Spec 2, 9, R31).
Performs full LEB128 instruction decoding of every function in the Code section
(unconditional, regardless of v128 local declarations) and inspects Type, Import,
Table, Memory, Global, and Custom (producers / target_features) sections.
"""
import collections
import hashlib
import json
import pathlib
import sys
from typing import Any


def read_uleb(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7


def read_sleb(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        shift += 7
        if (b & 0x80) == 0:
            if b & 0x40:
                result |= -(1 << shift)
            return result, pos


def decode_function_body(
    buf: bytes,
    start: int,
    end: int,
    func_idx: int,
    fd_counts: collections.Counter[int],
    fe_counts: collections.Counter[int],
    fc_counts: collections.Counter[int],
    decode_errors: list[str],
) -> int:
    """Decode one WASM function body, returning v128 local declaration count."""
    p = start
    v128_locals = 0
    local_decl_count, p = read_uleb(buf, p)
    for _ in range(local_decl_count):
        cnt, p = read_uleb(buf, p)
        val_type = buf[p]
        p += 1
        if val_type == 0x7B:  # v128
            v128_locals += cnt

    while p < end:
        op = buf[p]
        p += 1
        if op in (0x00, 0x01, 0x05, 0x0B, 0x0F, 0x1A, 0x1B):
            pass
        elif op in (0x02, 0x03, 0x04):  # block, loop, if: blocktype
            bt = buf[p]
            if bt in (0x40, 0x7F, 0x7E, 0x7D, 0x7C, 0x7B, 0x70, 0x6F):
                p += 1
            else:
                _, p = read_sleb(buf, p)
        elif op in (0x0C, 0x0D, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0xD0, 0xD2):
            _, p = read_uleb(buf, p)
        elif op == 0x0E:  # br_table
            cnt, p = read_uleb(buf, p)
            for _ in range(cnt + 1):
                _, p = read_uleb(buf, p)
        elif op == 0x11:  # call_indirect
            _, p = read_uleb(buf, p)
            _, p = read_uleb(buf, p)
        elif op == 0x1C:  # select t*
            cnt, p = read_uleb(buf, p)
            p += cnt
        elif 0x28 <= op <= 0x3E:  # memory load/store: align, offset
            _, p = read_uleb(buf, p)
            _, p = read_uleb(buf, p)
        elif op in (0x3F, 0x40):  # memory.size, memory.grow
            _, p = read_uleb(buf, p)
        elif op in (0x41, 0x42):  # i32.const, i64.const
            _, p = read_sleb(buf, p)
        elif op == 0x43:  # f32.const
            p += 4
        elif op == 0x44:  # f64.const
            p += 8
        elif 0x45 <= op <= 0xC4 or op == 0xD1:  # numeric / conversion / ref.is_null
            pass
        elif op == 0xFC:  # misc / saturating trunc / bulk memory / table ops
            sub, p = read_uleb(buf, p)
            fc_counts[sub] += 1
            if sub <= 7:
                pass
            elif sub == 8:  # memory.init
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
            elif sub == 9:  # data.drop
                _, p = read_uleb(buf, p)
            elif sub == 10:  # memory.copy
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
            elif sub == 11:  # memory.fill
                _, p = read_uleb(buf, p)
            elif sub in (12, 14):  # table.init, table.copy
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
            elif sub in (13, 15, 16, 17):  # elem.drop, table.grow/size/fill
                _, p = read_uleb(buf, p)
            else:
                decode_errors.append(f"func[{func_idx}]: unknown 0xfc subop 0x{sub:x}")
                break
        elif op == 0xFD:  # SIMD (0x00..0xff) & Relaxed SIMD (0x100..0x113)
            sub, p = read_uleb(buf, p)
            fd_counts[sub] += 1
            if (0x00 <= sub <= 0x0B) or sub in (0x5C, 0x5D):  # v128 memarg
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
            elif sub in (0x0C, 0x0D):  # v128.const / i8x16.shuffle (16-byte imm)
                p += 16
            elif 0x15 <= sub <= 0x22:  # extract_lane / replace_lane (1-byte laneidx)
                p += 1
            elif 0x54 <= sub <= 0x5B:  # v128.load/store_lane (memarg + 1-byte laneidx)
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
                p += 1
            else:
                pass  # remaining SIMD & Relaxed SIMD opcodes have no immediates
        elif op == 0xFE:  # Threads / Atomics
            sub, p = read_uleb(buf, p)
            fe_counts[sub] += 1
            if sub == 0x03:  # atomic.fence (1-byte reserved 0x00)
                p += 1
            else:  # atomic load/store/rmw/cmpxchg/wait/notify: memarg
                _, p = read_uleb(buf, p)
                _, p = read_uleb(buf, p)
        else:
            decode_errors.append(f"func[{func_idx}]: unknown opcode 0x{op:02x} at byte {p - 1}")
            break

    if p != end:
        decode_errors.append(f"func[{func_idx}]: body end mismatch ({p} != {end})")
    return v128_locals


def skip_init_expr(buf: bytes, pos: int) -> int:
    """Skip a constant init_expr ending with 0x0b."""
    while pos < len(buf):
        op = buf[pos]
        pos += 1
        if op == 0x0B:
            return pos
        elif op in (0x41, 0x42):
            _, pos = read_sleb(buf, pos)
        elif op == 0x43:
            pos += 4
        elif op == 0x44:
            pos += 8
        elif op in (0x23, 0xD0, 0xD2):
            _, pos = read_uleb(buf, pos)
        elif op == 0xFD:
            sub, pos = read_uleb(buf, pos)
            if sub == 0x0C:
                pos += 16
        else:
            raise ValueError(f"Unsupported opcode 0x{op:02x} in global init_expr")
    raise ValueError("Unterminated init_expr")


DISALLOWED_IMPORT_TOKENS = (
    "random",
    "getrandomvalues",
    "crypto",
    "date_now",
    "datenow",
    "__wbg_random",
    "__wbg_getrandomvalues",
)

TIMING_IMPORT_TOKENS = (
    "performance",
    "__wbg_now_",
)


def audit_wasm(wasm_path: pathlib.Path) -> dict[str, Any]:
    data = wasm_path.read_bytes()
    if data[:4] != b"\x00asm":
        raise ValueError("Invalid WASM magic header")

    sha256_hex = hashlib.sha256(data).hexdigest()
    pos = 8
    n = len(data)

    function_count = 0
    v128_local_decls = 0
    v128_type_refs = 0
    v128_global_decls = 0
    shared_memory_count = 0
    table_count = 0
    memory_count = 0

    imports: list[dict[str, str]] = []
    disallowed_imports: list[str] = []
    timing_imports: list[str] = []

    fd_counts: collections.Counter[int] = collections.Counter()
    fe_counts: collections.Counter[int] = collections.Counter()
    fc_counts: collections.Counter[int] = collections.Counter()
    decode_errors: list[str] = []

    producers_raw = ""
    target_features: list[str] = []

    while pos < n:
        sec_id = data[pos]
        pos += 1
        sec_size, pos = read_uleb(data, pos)
        sec_end = pos + sec_size

        if sec_id == 0:  # Custom section
            name_len, p = read_uleb(data, pos)
            name = data[p : p + name_len].decode("utf-8", errors="replace")
            payload_start = p + name_len
            if name == "producers":
                producers_raw = data[payload_start:sec_end].decode("utf-8", errors="replace")
            elif name == "target_features":
                fcnt, q = read_uleb(data, payload_start)
                for _ in range(fcnt):
                    prefix = chr(data[q])
                    q += 1
                    flen, q = read_uleb(data, q)
                    fname = data[q : q + flen].decode("utf-8", errors="replace")
                    q += flen
                    target_features.append(f"{prefix}{fname}")

        elif sec_id == 1:  # Type section
            cnt, p = read_uleb(data, pos)
            for _ in range(cnt):
                form = data[p]
                p += 1
                if form != 0x60:
                    decode_errors.append(f"Type section: unexpected form 0x{form:02x}")
                    break
                param_cnt, p = read_uleb(data, p)
                for _ in range(param_cnt):
                    if data[p] == 0x7B:
                        v128_type_refs += 1
                    p += 1
                res_cnt, p = read_uleb(data, p)
                for _ in range(res_cnt):
                    if data[p] == 0x7B:
                        v128_type_refs += 1
                    p += 1

        elif sec_id == 2:  # Import section
            cnt, p = read_uleb(data, pos)
            for _ in range(cnt):
                mlen, p = read_uleb(data, p)
                mod = data[p : p + mlen].decode("utf-8", errors="replace")
                p += mlen
                nlen, p = read_uleb(data, p)
                nm = data[p : p + nlen].decode("utf-8", errors="replace")
                p += nlen
                kind = data[p]
                p += 1
                kind_name = {0: "func", 1: "table", 2: "memory", 3: "global"}.get(kind, f"kind_{kind}")
                if kind == 0:  # func
                    _, p = read_uleb(data, p)
                elif kind == 1:  # table
                    p += 1  # elemtype
                    fl = data[p]
                    p += 1
                    _, p = read_uleb(data, p)
                    if fl & 0x01:
                        _, p = read_uleb(data, p)
                elif kind == 2:  # memory
                    fl = data[p]
                    p += 1
                    if fl & 0x02:
                        shared_memory_count += 1
                    _, p = read_uleb(data, p)
                    if fl & 0x01:
                        _, p = read_uleb(data, p)
                elif kind == 3:  # global
                    vtype = data[p]
                    p += 2  # valtype + mutability
                    if vtype == 0x7B:
                        v128_global_decls += 1

                imports.append({"module": mod, "name": nm, "kind": kind_name})
                # RL-060: scan both import module namespace and field name
                full_import = f"{mod}.{nm}".lower()
                if any(tok in full_import for tok in DISALLOWED_IMPORT_TOKENS):
                    disallowed_imports.append(f"{mod}.{nm}")
                elif any(tok in full_import for tok in TIMING_IMPORT_TOKENS):
                    timing_imports.append(f"{mod}.{nm}")

        elif sec_id == 4:  # Table section
            cnt, p = read_uleb(data, pos)
            table_count = cnt
            for _ in range(cnt):
                p += 1  # elemtype
                fl = data[p]
                p += 1
                _, p = read_uleb(data, p)
                if fl & 0x01:
                    _, p = read_uleb(data, p)

        elif sec_id == 5:  # Memory section
            cnt, p = read_uleb(data, pos)
            memory_count = cnt
            for _ in range(cnt):
                fl = data[p]
                p += 1
                if fl & 0x02:  # shared memory flag
                    shared_memory_count += 1
                _, p = read_uleb(data, p)
                if fl & 0x01:
                    _, p = read_uleb(data, p)

        elif sec_id == 6:  # Global section
            cnt, p = read_uleb(data, pos)
            for _ in range(cnt):
                vtype = data[p]
                p += 2  # valtype + mutability
                if vtype == 0x7B:
                    v128_global_decls += 1
                p = skip_init_expr(data, p)

        elif sec_id == 10:  # Code section (full unconditional instruction decode)
            count, p = read_uleb(data, pos)
            function_count = count
            for func_idx in range(count):
                body_size, p = read_uleb(data, p)
                body_end = p + body_size
                v128_local_decls += decode_function_body(
                    data, p, body_end, func_idx, fd_counts, fe_counts, fc_counts, decode_errors
                )
                p = body_end
            if p != sec_end:
                decode_errors.append(f"Code section end mismatch ({p} != {sec_end})")

        pos = sec_end

    standard_simd_opcodes = sum(v for k, v in fd_counts.items() if k < 0x100)
    relaxed_simd_opcodes = sum(v for k, v in fd_counts.items() if k >= 0x100)
    total_simd_opcodes = standard_simd_opcodes + relaxed_simd_opcodes
    atomic_opcodes = sum(fe_counts.values())

    # RL-076: require both standard_simd_opcodes == 0 and relaxed_simd_opcodes == 0
    passed = (
        len(decode_errors) == 0
        and v128_local_decls == 0
        and v128_type_refs == 0
        and v128_global_decls == 0
        and standard_simd_opcodes == 0
        and relaxed_simd_opcodes == 0
        and atomic_opcodes == 0
        and shared_memory_count == 0
        and len(disallowed_imports) == 0
    )

    return {
        "wasmPath": str(wasm_path),
        "byteLength": len(data),
        "sha256": sha256_hex,
        "functionCount": function_count,
        "tableCount": table_count,
        "memoryCount": memory_count,
        "sharedMemoryCount": shared_memory_count,
        "v128LocalDecls": v128_local_decls,
        "v128TypeRefs": v128_type_refs,
        "v128GlobalDecls": v128_global_decls,
        "simdOpcodesDetected": total_simd_opcodes,
        "standardSimdOpcodes": standard_simd_opcodes,
        "relaxedSimdOpcodes": relaxed_simd_opcodes,
        "relaxedSimdPresent": relaxed_simd_opcodes > 0,
        "atomicOpcodes": atomic_opcodes,
        "miscBulkOpcodes": {hex(k): v for k, v in sorted(fc_counts.items())},
        "importCount": len(imports),
        "disallowedImports": disallowed_imports,
        "timingImports": timing_imports,
        "timingImportsNote": (
            "performance.now imports are gated behind world.profilerEnabled (must remain false during simulation/scoring)"
            if timing_imports
            else "none"
        ),
        "targetFeatures": target_features,
        "producersPrintable": "".join(ch if 32 <= ord(ch) < 127 else " " for ch in producers_raw).strip(),
        "decodeErrors": decode_errors,
        "pass": passed,
    }


def main() -> int:
    default_path = (
        pathlib.Path(__file__).resolve().parent.parent
        / "node_modules/@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm"
    )
    target = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else default_path
    report = audit_wasm(target)
    print(json.dumps(report, indent=2))
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
