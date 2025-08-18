for p in pathlib.Path(".").rglob("*.py"):
    s = p.read_text()
    s2 = re.sub(r'(?m)^\t+', lambda m: ' ' * (4*len(m.group(0))), s)
    if s != s2:
        p.write_text(s2)
        print("fixed:", p)
