// OpenSSH's ProxyUseFdpass accepts a connected socket on stdout. Set TCP_NODELAY
// before login so small handshake packets need not wait for an earlier ACK.
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static int dial(const char *host, const char *port, int family) {
    struct addrinfo hints = {.ai_family = family, .ai_socktype = SOCK_STREAM,
                             .ai_flags = AI_NUMERICSERV};
    struct addrinfo *addresses;
    int error = getaddrinfo(host, port, &hints, &addresses);
    if (error != 0) {
        fprintf(stderr, "Could not resolve hostname %s: %s\n", host, gai_strerror(error));
        return -1;
    }
    int fd = -1;
    int failure = EHOSTUNREACH;
    for (struct addrinfo *addr = addresses; addr; addr = addr->ai_next) {
        fd = socket(addr->ai_family, addr->ai_socktype, addr->ai_protocol);
        if (fd >= 0 && connect(fd, addr->ai_addr, addr->ai_addrlen) == 0) break;
        failure = errno;
        if (fd >= 0) close(fd);
        fd = -1;
    }
    freeaddrinfo(addresses);
    if (fd < 0) {
        fprintf(stderr, "connect to host %s port %s: %s\n", host, port, strerror(failure));
    }
    return fd;
}

static int hand_over(int fd) {
    char byte = 0;
    struct iovec data = {.iov_base = &byte, .iov_len = 1};
    union {
        struct cmsghdr align;
        char bytes[CMSG_SPACE(sizeof(int))];
    } control = {0};
    struct msghdr msg = {.msg_iov = &data, .msg_iovlen = 1,
                         .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes)};
    struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(fd));
    memcpy(CMSG_DATA(header), &fd, sizeof(fd));
    if (sendmsg(STDOUT_FILENO, &msg, 0) != 1) {
        perror("Passing the TCP socket to ssh");
        return 1;
    }
#ifdef __APPLE__
    // On macOS closing the last local reference in transit can shut down the
    // connection. ssh closes its end of the socket pair after taking the fd.
    struct pollfd receipt = {.fd = STDOUT_FILENO, .events = POLLIN};
    poll(&receipt, 1, 3000);
#endif
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 4) return 1;
    int family;
    if (strcmp(argv[3], "inet") == 0) family = AF_INET;
    else if (strcmp(argv[3], "inet6") == 0) family = AF_INET6;
    else if (strcmp(argv[3], "any") == 0) family = AF_UNSPEC;
    else return 1;

    // ssh's ConnectTimeout does not bound a blocking ProxyCommand.
    alarm(10);
    int fd = dial(argv[1], argv[2], family);
    if (fd < 0) return 1;
    alarm(0);
    int on = 1;
    if (setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof(on)) < 0) {
        perror("TCP_NODELAY");
    }
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, sizeof(on));
    int result = hand_over(fd);
    close(fd);
    return result;
}
