import numpy as np
import openvino as ov
from openvino import opset13 as op
print("OpenVINO", ov.__version__)
core = ov.Core()
print(core.available_devices)
passed = []
devices = [d for d in core.available_devices if d.split('.')[0] in ('NPU','GPU')]
for dev in devices:
    try:
        print(dev, core.get_property(dev, "FULL_DEVICE_NAME"))
        x=op.parameter([1,16,8,8], np.float32, name="x")
        weights=op.constant(np.eye(16,dtype=np.float32).reshape(16,16,1,1)*2)
        conv=op.convolution(x,weights,[1,1],[0,0],[0,0],[1,1])
        net=ov.Model([op.relu(conv)], [x], "DeviceTest")
        cm=core.compile_model(net,dev)
        a=np.arange(-512,512,dtype=np.float32).reshape(1,16,8,8)/128
        out=cm([a])[0]
        np.testing.assert_allclose(out,np.maximum(2*a,0),atol=1e-3)
        actual = list(cm.get_property("EXECUTION_DEVICES"))
        if not actual or not all(d == dev or d.startswith(dev + ".") for d in actual):
            raise RuntimeError("Unexpected backend: " + repr(actual))
        print("PASS", actual, out.shape, float(out.sum()))
        passed.append(dev)
    except Exception as e:
        print('ERROR',dev,str(e)[:600])

if not devices or len(passed) != len(devices):
    raise SystemExit(1)
