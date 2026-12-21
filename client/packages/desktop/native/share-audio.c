/*
 * meza-share-audio: system audio for a Linux screen share, without Meza's own.
 *
 * Creates a virtual microphone, "Meza screen share audio", and links every
 * app's playback stream into it except those whose process is the one given
 * with --exclude-tree or a descendant of it: Meza's audio service plays the
 * call, the streams being watched, the soundboard and notification sounds.
 * Streams that start later are linked as they appear. The renderer records
 * the microphone with getUserMedia.
 *
 *   meza-share-audio --exclude-tree PID
 *       Runs until stdin closes, its parent dies, SIGTERM or SIGINT, or any
 *       PipeWire error. Prints one line on stdout once the microphone is
 *       ready to record:
 *           ready <its description>
 *       Logs go to stderr.
 *   meza-share-audio --probe
 *       Exits 0 when PipeWire runs and plays the desktop's audio.
 *
 * Exit codes: 0 done, 1 error, 2 no PipeWire, 3 PipeWire without audio,
 * 64 bad arguments.
 *
 * Nothing it makes outlives it: the node and links are created through its
 * own connection without object.linger, so PipeWire destroys them when the
 * connection closes, however the process ends. It never changes a node it
 * didn't create; it reads apps' properties and adds and removes its links.
 *
 * Needs libpipewire-0.3 only. Releases build it on Ubuntu 22.04 (glibc 2.35,
 * libpipewire 0.3.48), the oldest base where PipeWire plays the desktop's
 * audio by default (Pop!_OS 22.04).
 */

#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#include <pipewire/pipewire.h>
#include <spa/utils/list.h>
#include <spa/utils/result.h>

#define NAME "meza-share-audio"
#define DESCRIPTION "Meza screen share audio"
/* /proc parent chains longer than this are not followed. */
#define MAX_DEPTH 128

enum { LEFT = 1, RIGHT = 2 };

struct data;

struct port {
	struct spa_list link;
	uint32_t id;
	uint32_t node_id;
	bool output;
	int sides; /* where an output port goes: LEFT | RIGHT */
	char channel[8]; /* of an input port, to find the microphone's */
};

struct node {
	struct spa_list link;
	struct data *d;
	uint32_t id;
	/* Bound only to read the properties, then dropped. */
	struct pw_proxy *proxy;
	struct spa_hook listener;
	bool have_info;
	uint32_t client_id; /* waiting for this client's process id */
	bool known;         /* decided whether to link */
	bool eligible;
	char name[64];
};

/* The client behind a node: native streams carry their process id here. */
struct client {
	struct spa_list link;
	struct data *d;
	uint32_t id;
	struct pw_proxy *proxy;
	struct spa_hook listener;
	bool known;
	pid_t pid; /* 0: none given */
};

struct out_link {
	struct spa_list link;
	struct pw_proxy *proxy;
	struct spa_hook listener;
	uint32_t out_port;
	uint32_t in_port;
};

struct data {
	struct pw_main_loop *main_loop;
	struct pw_loop *loop;
	struct pw_context *context;
	struct pw_core *core;
	struct spa_hook core_listener;
	struct pw_registry *registry;
	struct spa_hook registry_listener;

	bool probe;
	pid_t root;
	int exit_code;

	int sync_seq;
	bool synced;
	bool have_link_factory;
	bool have_adapter;
	bool have_audio_sink;
	int taken; /* nodes already described as DESCRIPTION[ (n)] */
	char description[64];
	char node_name[64];

	struct pw_proxy *mic;
	struct spa_hook mic_listener;
	uint32_t mic_id;
	uint32_t mic_in[2]; /* its input ports: FL, FR */
	bool ready;

	struct spa_list ports;
	struct spa_list clients;
	struct spa_list nodes;
	struct spa_list links;
};

static void quit(struct data *d, int code)
{
	if (d->exit_code == 0)
		d->exit_code = code;
	pw_main_loop_quit(d->main_loop);
}

/* ---- Which processes are Meza's ------------------------------------- */

/* The parent of pid, from /proc/pid/stat; -1 when unreadable. */
static pid_t parent_of(pid_t pid)
{
	char path[64], buf[1024];
	snprintf(path, sizeof(path), "/proc/%d/stat", (int)pid);
	FILE *f = fopen(path, "re");
	if (!f)
		return -1;
	size_t n = fread(buf, 1, sizeof(buf) - 1, f);
	fclose(f);
	buf[n] = '\0';
	/* "pid (comm) state ppid ...": comm may hold spaces and ')'. */
	char *end = strrchr(buf, ')');
	int ppid;
	if (!end || sscanf(end + 1, " %*c %d", &ppid) != 1)
		return -1;
	return ppid;
}

/* 1: pid is root or below it; 0: it isn't; -1: unknown (gone, unreadable). */
static int in_tree(pid_t pid, pid_t root)
{
	for (int i = 0; i < MAX_DEPTH; i++) {
		if (pid == root)
			return 1;
		if (pid <= 1)
			return 0;
		pid = parent_of(pid);
		if (pid < 0)
			return -1;
	}
	return 0;
}

/* ---- Channels ------------------------------------------------------- */

/* Which side of the stereo microphone an app's channel goes to. */
static int sides_of(const char *ch)
{
	if (!ch || !*ch || !strcmp(ch, "MONO") || !strcmp(ch, "UNK"))
		return LEFT | RIGHT;
	if (!strncmp(ch, "LFE", 3))
		return 0;
	if (!strcmp(ch, "AUX0"))
		return LEFT;
	if (!strcmp(ch, "AUX1"))
		return RIGHT;
	if (!strncmp(ch, "AUX", 3))
		return 0;
	/* FL RL SL TFL..., FR..., FC RC TC TFC..., FLC FRC, FLW FRW, FLH FRH */
	size_t n = strlen(ch);
	char last = ch[n - 1];
	if (n > 2 && strchr("CWH", last) && (ch[n - 2] == 'L' || ch[n - 2] == 'R'))
		last = ch[n - 2];
	if (last == 'L')
		return LEFT;
	if (last == 'R')
		return RIGHT;
	if (last == 'C')
		return LEFT | RIGHT;
	return 0;
}

/* ---- Lookups -------------------------------------------------------- */

static struct node *find_node(struct data *d, uint32_t id)
{
	struct node *n;
	spa_list_for_each(n, &d->nodes, link) if (n->id == id) return n;
	return NULL;
}

static struct port *find_port(struct data *d, uint32_t id)
{
	struct port *p;
	spa_list_for_each(p, &d->ports, link) if (p->id == id) return p;
	return NULL;
}

/* ---- Links ---------------------------------------------------------- */

static void link_free(struct out_link *l)
{
	spa_list_remove(&l->link);
	spa_hook_remove(&l->listener);
	/* Without object.linger, this destroys the link as well. */
	pw_proxy_destroy(l->proxy);
	free(l);
}

static void link_removed(void *data)
{
	link_free(data); /* a port it joined went away */
}

static const struct pw_proxy_events link_events = {
	PW_VERSION_PROXY_EVENTS,
	.removed = link_removed,
};

static void make_link(struct data *d, struct port *out, uint32_t in_port)
{
	struct out_link *l;
	spa_list_for_each(l, &d->links, link)
	{
		if (l->out_port == out->id && l->in_port == in_port)
			return;
	}
	char on[16], op[16], in[16], ip[16];
	snprintf(on, sizeof(on), "%u", out->node_id);
	snprintf(op, sizeof(op), "%u", out->id);
	snprintf(in, sizeof(in), "%u", d->mic_id);
	snprintf(ip, sizeof(ip), "%u", in_port);
	struct pw_properties *props = pw_properties_new(
		PW_KEY_LINK_OUTPUT_NODE, on, PW_KEY_LINK_OUTPUT_PORT, op,
		PW_KEY_LINK_INPUT_NODE, in, PW_KEY_LINK_INPUT_PORT, ip,
		PW_KEY_OBJECT_LINGER, "false", NULL);
	struct pw_proxy *proxy = NULL;
	if (props) {
		proxy = pw_core_create_object(d->core, "link-factory",
					      PW_TYPE_INTERFACE_Link, PW_VERSION_LINK,
					      &props->dict, 0);
		pw_properties_free(props);
	}
	l = proxy ? calloc(1, sizeof(*l)) : NULL;
	if (!l) {
		fprintf(stderr, NAME ": could not create a link\n");
		if (proxy)
			pw_proxy_destroy(proxy);
		quit(d, 1);
		return;
	}
	l->proxy = proxy;
	l->out_port = out->id;
	l->in_port = in_port;
	pw_proxy_add_listener(proxy, &l->listener, &link_events, l);
	spa_list_append(&d->links, &l->link);
}

/* Link one of an app's output ports into the microphone, if it should be. */
static void link_port(struct data *d, struct port *p)
{
	if (!d->ready || !p->output || !p->sides)
		return;
	struct node *n = find_node(d, p->node_id);
	if (!n || !n->known || !n->eligible)
		return;
	if (p->sides & LEFT)
		make_link(d, p, d->mic_in[0]);
	if (p->sides & RIGHT)
		make_link(d, p, d->mic_in[1]);
}

static void link_node(struct data *d, uint32_t node_id)
{
	struct port *p;
	spa_list_for_each(p, &d->ports, link) if (p->node_id == node_id)
		link_port(d, p);
}

static void unlink_port(struct data *d, uint32_t port_id)
{
	struct out_link *l, *t;
	spa_list_for_each_safe(l, t, &d->links, link) if (l->out_port == port_id)
		link_free(l);
}

static void unlink_node(struct data *d, uint32_t node_id)
{
	struct port *p;
	spa_list_for_each(p, &d->ports, link) if (p->node_id == node_id)
		unlink_port(d, p->id);
}

/* ---- Apps' nodes ---------------------------------------------------- */

static void node_drop_proxy(struct node *n)
{
	if (!n->proxy)
		return;
	spa_hook_remove(&n->listener);
	pw_proxy_destroy(n->proxy);
	n->proxy = NULL;
}

static bool is_true(const char *s)
{
	return s && (!strcmp(s, "true") || !strcmp(s, "1"));
}

/* An app's stream with inputs is a filter: it replays others. */
static bool has_input_port(struct data *d, uint32_t node_id)
{
	struct port *p;
	spa_list_for_each(p, &d->ports, link) if (p->node_id == node_id && !p->output)
		return true;
	return false;
}

/*
 * Decide whether a node is linked, now that its process is known. Its ports
 * may have come first (they do for streams there before the share), so they
 * are looked at here as well as when they arrive.
 */
static void decide(struct node *n, pid_t pid)
{
	struct data *d = n->d;
	n->known = true;
	n->client_id = SPA_ID_INVALID;
	int ours = pid > 0 ? in_tree(pid, d->root) : 0;
	bool filter = has_input_port(d, n->id);
	n->eligible = ours == 0 && !filter;
	if (filter)
		fprintf(stderr, NAME ": not linking %u (%s, pid %d): a filter\n",
			n->id, n->name, (int)pid);
	else if (ours != 0)
		fprintf(stderr, NAME ": not linking %u (%s, pid %d): %s\n", n->id,
			n->name, (int)pid, ours > 0 ? "Meza's" : "process unknown");
	else
		fprintf(stderr, NAME ": linking %u (%s, pid %d)\n", n->id, n->name,
			(int)pid);
	if (n->eligible)
		link_node(d, n->id);
}

static void client_drop_proxy(struct client *c)
{
	if (!c->proxy)
		return;
	spa_hook_remove(&c->listener);
	pw_proxy_destroy(c->proxy);
	c->proxy = NULL;
}

static void client_info(void *data, const struct pw_client_info *info)
{
	struct client *c = data;
	if (c->known || !info->props)
		return;
	const char *pid_s = spa_dict_lookup(info->props, PW_KEY_APP_PROCESS_ID);
	c->known = true;
	c->pid = pid_s ? (pid_t)atoi(pid_s) : 0;
	client_drop_proxy(c);
	struct node *n;
	spa_list_for_each(n, &c->d->nodes, link)
	{
		if (!n->known && n->client_id == c->id)
			decide(n, c->pid);
	}
}

static const struct pw_client_events client_events = {
	PW_VERSION_CLIENT_EVENTS,
	.info = client_info,
};

static struct client *get_client(struct data *d, uint32_t id)
{
	struct client *c;
	spa_list_for_each(c, &d->clients, link) if (c->id == id) return c;
	c = calloc(1, sizeof(*c));
	if (!c)
		return NULL;
	c->d = d;
	c->id = id;
	c->proxy = pw_registry_bind(d->registry, id, PW_TYPE_INTERFACE_Client,
				    PW_VERSION_CLIENT, 0);
	if (!c->proxy) {
		free(c);
		return NULL;
	}
	pw_proxy_add_object_listener(c->proxy, &c->listener, &client_events, c);
	spa_list_append(&d->clients, &c->link);
	return c;
}

static void node_info(void *data, const struct pw_node_info *info)
{
	struct node *n = data;
	struct data *d = n->d;
	if (n->have_info || !info->props)
		return;
	n->have_info = true;
	const struct spa_dict *props = info->props;
	const char *name = spa_dict_lookup(props, PW_KEY_NODE_NAME);
	const char *pid_s = spa_dict_lookup(props, PW_KEY_APP_PROCESS_ID);
	const char *client_s = spa_dict_lookup(props, PW_KEY_CLIENT_ID);
	snprintf(n->name, sizeof(n->name), "%s", name ? name : "?");
	node_drop_proxy(n);

	if (spa_dict_lookup(props, "node.link-group") ||
	    is_true(spa_dict_lookup(props, "node.virtual"))) {
		/*
		 * Loopbacks, filter chains, echo cancellers and effects replay
		 * other streams, Meza's included. The streams they replay are
		 * linked themselves.
		 */
		n->known = true;
		n->eligible = false;
		fprintf(stderr, NAME ": not linking %u (%s): replays other streams\n",
			n->id, n->name);
		return;
	}
	if (pid_s) {
		decide(n, (pid_t)atoi(pid_s));
		return;
	}
	if (!client_s) {
		decide(n, 0);
		return;
	}
	struct client *c = get_client(d, (uint32_t)strtoul(client_s, NULL, 10));
	if (!c) {
		quit(d, 1);
		return;
	}
	if (c->known) {
		decide(n, c->pid);
		return;
	}
	n->client_id = c->id;
}

static const struct pw_node_events node_events = {
	PW_VERSION_NODE_EVENTS,
	.info = node_info,
};

static void add_app_node(struct data *d, uint32_t id)
{
	struct node *n = calloc(1, sizeof(*n));
	if (!n) {
		quit(d, 1);
		return;
	}
	n->d = d;
	n->id = id;
	n->client_id = SPA_ID_INVALID;
	n->proxy = pw_registry_bind(d->registry, id, PW_TYPE_INTERFACE_Node,
				    PW_VERSION_NODE, 0);
	if (!n->proxy) {
		free(n);
		quit(d, 1);
		return;
	}
	pw_proxy_add_object_listener(n->proxy, &n->listener, &node_events, n);
	spa_list_append(&d->nodes, &n->link);
}

/* ---- The microphone ------------------------------------------------- */

/* Records the port if it is one of the microphone's inputs. */
static bool note_mic_port(struct data *d, struct port *p)
{
	if (d->mic_id == SPA_ID_INVALID || p->node_id != d->mic_id)
		return false;
	if (!p->output && !strcmp(p->channel, "FL"))
		d->mic_in[0] = p->id;
	else if (!p->output && !strcmp(p->channel, "FR"))
		d->mic_in[1] = p->id;
	return true;
}

static void check_ready(struct data *d)
{
	if (d->ready || d->mic_id == SPA_ID_INVALID || !d->mic_in[0] || !d->mic_in[1])
		return;
	d->ready = true;
	printf("ready %s\n", d->description);
	fflush(stdout);
	struct node *n;
	spa_list_for_each(n, &d->nodes, link) link_node(d, n->id);
}

static void mic_bound(void *data, uint32_t global_id)
{
	struct data *d = data;
	d->mic_id = global_id;
	/* Its ports may have been announced before its id was known. */
	struct port *p;
	spa_list_for_each(p, &d->ports, link) note_mic_port(d, p);
	check_ready(d);
}

static void mic_removed(void *data)
{
	struct data *d = data;
	fprintf(stderr, NAME ": the microphone was removed\n");
	quit(d, 1);
}

static const struct pw_proxy_events mic_events = {
	PW_VERSION_PROXY_EVENTS,
	.bound = mic_bound,
	.removed = mic_removed,
};

static void create_mic(struct data *d)
{
	if (d->taken > 0)
		snprintf(d->description, sizeof(d->description), DESCRIPTION " (%d)",
			 d->taken + 1);
	else
		snprintf(d->description, sizeof(d->description), DESCRIPTION);
	snprintf(d->node_name, sizeof(d->node_name), "meza-screen-share-audio.%d",
		 (int)getpid());
	struct pw_properties *props = pw_properties_new(
		"factory.name", "support.null-audio-sink",
		PW_KEY_NODE_NAME, d->node_name,
		PW_KEY_NODE_DESCRIPTION, d->description,
		PW_KEY_MEDIA_CLASS, "Audio/Source/Virtual",
		"audio.position", "FL,FR",
		/* Never chosen as the default microphone over a real one. */
		"priority.session", "0",
		"priority.driver", "0",
		/* Not remembered by the session manager: nothing left behind. */
		"state.restore-props", "false",
		"state.restore-target", "false",
		"node.passive", "false",
		PW_KEY_OBJECT_LINGER, "false", NULL);
	if (!props) {
		quit(d, 1);
		return;
	}
	d->mic = pw_core_create_object(d->core, "adapter", PW_TYPE_INTERFACE_Node,
				       PW_VERSION_NODE, &props->dict, 0);
	pw_properties_free(props);
	if (!d->mic) {
		fprintf(stderr, NAME ": could not create the microphone\n");
		quit(d, 1);
		return;
	}
	pw_proxy_add_listener(d->mic, &d->mic_listener, &mic_events, d);
}

/* ---- Registry ------------------------------------------------------- */

static void registry_global(void *data, uint32_t id, uint32_t permissions,
			    const char *type, uint32_t version,
			    const struct spa_dict *props)
{
	struct data *d = data;
	(void)permissions;
	(void)version;
	if (!props)
		return;

	if (!strcmp(type, PW_TYPE_INTERFACE_Factory)) {
		const char *f = spa_dict_lookup(props, "factory.name");
		if (f && !strcmp(f, "link-factory"))
			d->have_link_factory = true;
		if (f && !strcmp(f, "adapter"))
			d->have_adapter = true;
		return;
	}

	if (!strcmp(type, PW_TYPE_INTERFACE_Node)) {
		const char *cls = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
		const char *desc = spa_dict_lookup(props, PW_KEY_NODE_DESCRIPTION);
		if (cls && !strcmp(cls, "Audio/Sink"))
			d->have_audio_sink = true;
		if (!d->synced && desc && !strncmp(desc, DESCRIPTION, strlen(DESCRIPTION)))
			d->taken++;
		if (!d->probe && cls && !strcmp(cls, "Stream/Output/Audio"))
			add_app_node(d, id);
		return;
	}

	if (!d->probe && !strcmp(type, PW_TYPE_INTERFACE_Port)) {
		const char *node_s = spa_dict_lookup(props, PW_KEY_NODE_ID);
		const char *dir = spa_dict_lookup(props, PW_KEY_PORT_DIRECTION);
		const char *ch = spa_dict_lookup(props, PW_KEY_AUDIO_CHANNEL);
		const char *mon = spa_dict_lookup(props, PW_KEY_PORT_MONITOR);
		if (!node_s || !dir)
			return;
		uint32_t node_id = (uint32_t)strtoul(node_s, NULL, 10);
		bool output = !strcmp(dir, "out");
		struct port *p = calloc(1, sizeof(*p));
		if (!p) {
			quit(d, 1);
			return;
		}
		p->id = id;
		p->node_id = node_id;
		p->output = output;
		p->sides = (output && !is_true(mon)) ? sides_of(ch) : 0;
		if (!output && ch)
			snprintf(p->channel, sizeof(p->channel), "%.7s", ch);
		spa_list_append(&d->ports, &p->link);

		if (note_mic_port(d, p)) {
			check_ready(d);
			return;
		}
		struct node *n = find_node(d, node_id);
		if (n && !output && n->eligible) {
			/* An app's stream with inputs is a filter: replays others. */
			n->eligible = false;
			unlink_node(d, node_id);
		}
		link_port(d, p);
	}
}

static void registry_global_remove(void *data, uint32_t id)
{
	struct data *d = data;
	if (id == d->mic_id) {
		fprintf(stderr, NAME ": the microphone went away\n");
		quit(d, 1);
		return;
	}
	struct port *p = find_port(d, id);
	if (p) {
		unlink_port(d, id);
		spa_list_remove(&p->link);
		free(p);
		return;
	}
	struct client *c;
	spa_list_for_each(c, &d->clients, link)
	{
		if (c->id == id) {
			client_drop_proxy(c);
			spa_list_remove(&c->link);
			free(c);
			return;
		}
	}
	struct node *n = find_node(d, id);
	if (n) {
		unlink_node(d, id);
		node_drop_proxy(n);
		spa_list_remove(&n->link);
		free(n);
	}
}

static const struct pw_registry_events registry_events = {
	PW_VERSION_REGISTRY_EVENTS,
	.global = registry_global,
	.global_remove = registry_global_remove,
};

/* ---- Core ----------------------------------------------------------- */

static bool is_link_proxy(struct data *d, uint32_t id)
{
	struct out_link *l;
	spa_list_for_each(l, &d->links, link)
	{
		if (pw_proxy_get_id(l->proxy) == id)
			return true;
	}
	return false;
}

static void core_error(void *data, uint32_t id, int seq, int res, const char *message)
{
	struct data *d = data;
	(void)seq;
	/*
	 * A link whose app stream ended between being announced and linked
	 * fails with ENOENT; the port's removal cleans it up. Everything else
	 * ends the helper, and with it everything it made.
	 */
	if (id != PW_ID_CORE && res == -ENOENT && is_link_proxy(d, id)) {
		fprintf(stderr, NAME ": a stream ended while linking: %s\n", message);
		return;
	}
	fprintf(stderr, NAME ": PipeWire error on %u: %s (%s)\n", id, message,
		spa_strerror(res));
	quit(d, 1);
}

static void core_done(void *data, uint32_t id, int seq)
{
	struct data *d = data;
	if (id != PW_ID_CORE || seq != d->sync_seq || d->synced)
		return;
	d->synced = true;
	if (d->probe) {
		quit(d, d->have_audio_sink && d->have_link_factory && d->have_adapter ? 0 : 3);
		if (d->exit_code == 3)
			fprintf(stderr, NAME ": PipeWire does not play this desktop's audio\n");
		return;
	}
	if (!d->have_link_factory || !d->have_adapter) {
		fprintf(stderr, NAME ": PipeWire lacks the link or adapter factory\n");
		quit(d, 3);
		return;
	}
	create_mic(d);
}

static const struct pw_core_events core_events = {
	PW_VERSION_CORE_EVENTS,
	.done = core_done,
	.error = core_error,
};

/* ---- Process -------------------------------------------------------- */

static void on_stdin(void *data, int fd, uint32_t mask)
{
	struct data *d = data;
	char buf[256];
	if (mask & SPA_IO_IN) {
		ssize_t n = read(fd, buf, sizeof(buf));
		if (n > 0 || (n < 0 && (errno == EAGAIN || errno == EINTR)))
			return; /* nothing is read from stdin; it only keeps us alive */
	}
	quit(d, 0);
}

static void on_signal(void *data, int signal_number)
{
	(void)signal_number;
	quit(data, 0);
}

static int usage(void)
{
	fprintf(stderr, "usage: " NAME " --exclude-tree PID | --probe\n");
	return 64;
}

int main(int argc, char *argv[])
{
	struct data d = {0};
	d.mic_id = SPA_ID_INVALID;
	spa_list_init(&d.ports);
	spa_list_init(&d.clients);
	spa_list_init(&d.nodes);
	spa_list_init(&d.links);

	if (argc == 2 && !strcmp(argv[1], "--probe")) {
		d.probe = true;
	} else if (argc == 3 && !strcmp(argv[1], "--exclude-tree")) {
		char *end;
		long root = strtol(argv[2], &end, 10);
		if (*end || root <= 1)
			return usage();
		d.root = (pid_t)root;
	} else {
		return usage();
	}

	if (!d.probe) {
		/* End with the parent; stdin's end covers a parent already gone. */
		pid_t parent = getppid();
		if (prctl(PR_SET_PDEATHSIG, SIGTERM) != 0 || getppid() != parent)
			return 0;
	}

	pw_init(&argc, &argv);
	d.main_loop = pw_main_loop_new(NULL);
	if (!d.main_loop)
		return 1;
	d.loop = pw_main_loop_get_loop(d.main_loop);
	pw_loop_add_signal(d.loop, SIGINT, on_signal, &d);
	pw_loop_add_signal(d.loop, SIGTERM, on_signal, &d);
	if (!d.probe)
		pw_loop_add_io(d.loop, STDIN_FILENO, SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR,
			       false, on_stdin, &d);

	int code = 0;
	d.context = pw_context_new(d.loop, NULL, 0);
	if (!d.context) {
		code = 1;
		goto out_loop;
	}
	d.core = pw_context_connect(d.context,
				    pw_properties_new(PW_KEY_APP_NAME, NAME, NULL), 0);
	if (!d.core) {
		fprintf(stderr, NAME ": no PipeWire: %s\n", strerror(errno));
		code = 2;
		goto out_context;
	}
	pw_core_add_listener(d.core, &d.core_listener, &core_events, &d);
	d.registry = pw_core_get_registry(d.core, PW_VERSION_REGISTRY, 0);
	pw_registry_add_listener(d.registry, &d.registry_listener, &registry_events, &d);
	d.sync_seq = pw_core_sync(d.core, PW_ID_CORE, 0);

	pw_main_loop_run(d.main_loop);
	code = d.exit_code;

	struct out_link *l, *lt;
	spa_list_for_each_safe(l, lt, &d.links, link) link_free(l);
	struct node *n, *nt;
	spa_list_for_each_safe(n, nt, &d.nodes, link)
	{
		node_drop_proxy(n);
		spa_list_remove(&n->link);
		free(n);
	}
	struct client *c, *ct;
	spa_list_for_each_safe(c, ct, &d.clients, link)
	{
		client_drop_proxy(c);
		spa_list_remove(&c->link);
		free(c);
	}
	struct port *p, *pt;
	spa_list_for_each_safe(p, pt, &d.ports, link)
	{
		spa_list_remove(&p->link);
		free(p);
	}
	if (d.mic) {
		spa_hook_remove(&d.mic_listener);
		pw_proxy_destroy(d.mic);
	}
	spa_hook_remove(&d.registry_listener);
	pw_proxy_destroy((struct pw_proxy *)d.registry);
	spa_hook_remove(&d.core_listener);
	pw_core_disconnect(d.core);
out_context:
	pw_context_destroy(d.context);
out_loop:
	pw_main_loop_destroy(d.main_loop);
	pw_deinit();
	return code;
}
