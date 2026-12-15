//! Explicit hardware acceptance. Ordinary `cargo test` compiles this suite without opening a device.
mod cases;

use serde_json::json;
use std::{
    future::Future,
    task::{Context, Poll, Waker},
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(15);

// The native adapter/device futures normally resolve on the first poll. Bound
// retries here so this test needs neither an async runtime nor a window system.
fn wait<T>(future: impl Future<Output = T>) -> T {
    let mut future = std::pin::pin!(future);
    let mut context = Context::from_waker(Waker::noop());
    let start = Instant::now();
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        assert!(start.elapsed() < TIMEOUT, "GPU initialization timed out");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn hardware_adapter() -> wgpu::Adapter {
    let name = std::env::var("ZENFG_GPU_BACKEND").unwrap_or_else(|_| {
        match std::env::consts::OS {
            "windows" => "dx12",
            "macos" => "metal",
            _ => "vulkan",
        }
        .into()
    });
    let backend = match name.as_str() {
        "dx12" => wgpu::Backends::DX12,
        "vulkan" => wgpu::Backends::VULKAN,
        "metal" => wgpu::Backends::METAL,
        _ => panic!("Unknown ZENFG_GPU_BACKEND: {name}"),
    };
    let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
    descriptor.backends = backend;
    let instance = wgpu::Instance::new(descriptor);
    wait(instance.enumerate_adapters(backend))
        .into_iter()
        .filter_map(|adapter| {
            let priority = match adapter.get_info().device_type {
                wgpu::DeviceType::DiscreteGpu => 0,
                wgpu::DeviceType::IntegratedGpu => 1,
                _ => return None,
            };
            Some((priority, adapter))
        })
        .min_by_key(|(priority, _)| *priority)
        .unwrap_or_else(|| panic!("No discrete or integrated GPU found for {name}"))
        .1
}

#[test]
#[ignore = "requires a physical GPU, run pnpm run test:gpu"]
fn hardware_acceptance() -> Result<(), zenfg::FrameGraphError> {
    let adapter = hardware_adapter();
    let info = adapter.get_info();
    let features = adapter.features() & wgpu::Features::TIMESTAMP_QUERY;
    let timing = !features.is_empty();
    let adapter_info = json!({
        "backend": format!("{:?}", info.backend).to_lowercase(),
        "name": info.name,
        "deviceType": format!("{:?}", info.device_type),
        "driver": info.driver,
        "driverInfo": info.driver_info,
        "timestampQuery": timing,
    });
    println!("Adapter: {adapter_info}");
    let (device, queue) = wait(adapter.request_device(&wgpu::DeviceDescriptor {
        required_features: features,
        ..Default::default()
    }))
    .expect("failed to open the selected GPU");

    let mut passed = Vec::new();
    let mut skipped = Vec::new();
    for (label, run) in cases::BASIC {
        println!("Checking {label}");
        run(&device, &queue)?;
        passed.push(label);
    }
    let label = "timing overflow and recovery";
    if timing {
        println!("Checking {label}");
        cases::timing(&device, &queue)?;
        passed.push(label);
    } else {
        skipped.push(format!("{label} (timestamp-query unavailable)"));
    }

    // A successful cargo exit alone can also mean that zero tests matched.
    let result = json!({"ok": true, "adapter": adapter_info, "passed": passed, "skipped": skipped});
    println!("ZENFG_GPU_RESULT={result}");
    Ok(())
}
