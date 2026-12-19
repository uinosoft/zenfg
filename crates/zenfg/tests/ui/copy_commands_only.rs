use zenfg::{Buffer, BufferRange, Frame, Texture, WriteContents};

fn record<'frame>(
    frame: &mut Frame<'frame>,
    src: Buffer<'frame>,
    dst: Buffer<'frame>,
    texture: Texture<'frame>,
) {
    let mut copy = frame.copy_commands("copy");
    let chained = copy.copy_buffer_to_buffer(src, 0, dst, 0, 4).unwrap();
    let _ = chained.buffer_copy_dst(dst, BufferRange::new(4, 4), WriteContents::Overwrite);
    let _ = copy.set_side_effect(true).texture_copy_src(texture);
    copy.finish_command(|_| Ok(())).unwrap();
}

fn main() {}
