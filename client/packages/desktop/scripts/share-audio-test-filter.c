/*
 * A stand-in for an app's filter, for test-share-audio.mjs: a playback stream
 * (Stream/Output/Audio) that also has an input port, without node.link-group,
 * so it could replay other streams, Meza's included. It outputs silence.
 */
#define _GNU_SOURCE
#include <string.h>

#include <pipewire/filter.h>
#include <pipewire/pipewire.h>

static void *out_port;

static void on_process(void *data, struct spa_io_position *position)
{
	(void)data;
	uint32_t n = position->clock.duration;
	float *out = pw_filter_get_dsp_buffer(out_port, n);
	if (out)
		memset(out, 0, n * sizeof(float));
}

static const struct pw_filter_events events = {
	PW_VERSION_FILTER_EVENTS,
	.process = on_process,
};

static void *add_port(struct pw_filter *filter, enum pw_direction direction,
		      const char *name)
{
	return pw_filter_add_port(
		filter, direction, PW_FILTER_PORT_FLAG_MAP_BUFFERS, 0,
		pw_properties_new(PW_KEY_FORMAT_DSP, "32 bit float mono audio",
				  PW_KEY_PORT_NAME, name, PW_KEY_AUDIO_CHANNEL,
				  "FL", NULL),
		NULL, 0);
}

int main(int argc, char *argv[])
{
	pw_init(&argc, &argv);
	struct pw_main_loop *loop = pw_main_loop_new(NULL);
	struct pw_filter *filter = pw_filter_new_simple(
		pw_main_loop_get_loop(loop), "meza-test-filter",
		pw_properties_new(PW_KEY_MEDIA_TYPE, "Audio",
				  PW_KEY_MEDIA_CATEGORY, "Filter",
				  PW_KEY_MEDIA_ROLE, "DSP", PW_KEY_MEDIA_CLASS,
				  "Stream/Output/Audio", NULL),
		&events, NULL);
	if (!add_port(filter, PW_DIRECTION_INPUT, "input_FL"))
		return 1;
	out_port = add_port(filter, PW_DIRECTION_OUTPUT, "output_FL");
	if (!out_port)
		return 1;
	if (pw_filter_connect(filter, PW_FILTER_FLAG_RT_PROCESS, NULL, 0) < 0)
		return 1;
	pw_main_loop_run(loop);
	return 0;
}
